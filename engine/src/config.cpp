#include "config.hpp"
#include "config_contracts.hpp"

#include <algorithm>
#include <array>
#include <map>
#include <iterator>
#include <regex>
#include <set>
#include <stdexcept>
#include <string_view>

namespace arena {
namespace {

[[noreturn]] void invalid(const std::string& where, const std::string& reason) {
    throw std::invalid_argument(where + ": " + reason);
}

bool digit(char ch) {
    return ch >= '0' && ch <= '9';
}

// Draft 2020-12 regards 1.0 and 1e3 as integers. Normalize decimal tokens
// before binary64 rounding could change a large seed or hide a fractional part.
std::string exact_integer(std::string_view token, const std::string& where) {
    const bool negative = token.front() == '-';
    size_t pos = negative ? 1 : 0;
    const size_t start = pos;
    while (pos < token.size() && digit(token[pos])) ++pos;
    if (pos == start || (pos > start + 1 && token[start] == '0'))
        invalid(where, "invalid JSON number");
    std::string digits(token.substr(start, pos - start));
    int64_t point = static_cast<int64_t>(digits.size());
    if (pos < token.size() && token[pos] == '.') {
        const size_t fraction = ++pos;
        while (pos < token.size() && digit(token[pos])) ++pos;
        if (pos == fraction) invalid(where, "missing digits after decimal point");
        digits += token.substr(fraction, pos - fraction);
    }
    if (pos < token.size() && (token[pos] == 'e' || token[pos] == 'E')) {
        ++pos;
        const bool minus = pos < token.size() && token[pos] == '-';
        if (pos < token.size() && (minus || token[pos] == '+')) ++pos;
        if (pos == token.size() || !digit(token[pos])) invalid(where, "invalid exponent");
        // Exponents larger than the input length plus 20 cannot produce a uint64.
        const int64_t cap = static_cast<int64_t>(token.size()) + 21;
        int64_t exponent = 0;
        while (pos < token.size() && digit(token[pos])) {
            exponent = std::min(cap, exponent * 10 + (token[pos++] - '0'));
        }
        point += minus ? -exponent : exponent;
    }
    if (pos != token.size()) invalid(where, "invalid JSON number");
    const auto first = digits.find_first_not_of('0');
    if (first == std::string::npos) return "0";
    const auto last = digits.find_last_not_of('0');
    if (point <= static_cast<int64_t>(last))
        invalid(where, "expected an integer, found a fractional number");
    // Only generation has no upper bound. A positive/negative out-of-range
    // marker is sufficient for bounds comparison and generation is never stored.
    if (point - static_cast<int64_t>(first) > 20) return negative ? "-1e99" : "1e99";
    std::string normalized = negative ? "-" : "";
    normalized += digits.substr(first, last - first + 1);
    normalized.append(static_cast<size_t>(point) - last - 1, '0');
    return normalized;
}

std::string normalize_numbers(std::string_view input, const std::string& where) {
    std::string result;
    result.reserve(input.size());
    for (size_t pos = 0; pos < input.size();) {
        const size_t start = pos;
        const char ch = input[pos++];
        if (ch == '"') {
            while (pos < input.size()) {
                const char current = input[pos++];
                if (current == '"') break;
                if (current == '\\' && pos < input.size()) ++pos;
            }
        } else if (ch == '-' || digit(ch)) {
            while (pos < input.size() &&
                   std::string_view("0123456789eE+.-").find(input[pos]) != std::string_view::npos)
                ++pos;
            result += exact_integer(input.substr(start, pos - start), where);
            continue;
        }
        result.append(input.substr(start, pos - start));
    }
    return result;
}

// After lexical normalization a floating representation can only be an integer
// outside the native signed/unsigned range. Contract bounds themselves fit.
bool integer_less(const Json& lhs, const Json& rhs) {
    if (lhs.is_number_float()) return lhs.get<double>() < 0;
    if (rhs.is_number_float()) return rhs.get<double>() > 0;
    const bool lhs_negative = !lhs.is_number_unsigned() && lhs.get<int64_t>() < 0;
    const bool rhs_negative = !rhs.is_number_unsigned() && rhs.get<int64_t>() < 0;
    if (lhs_negative != rhs_negative) return lhs_negative;
    return lhs_negative ? lhs.get<int64_t>() < rhs.get<int64_t>()
                        : lhs.get<uint64_t>() < rhs.get<uint64_t>();
}

void check_size(size_t size, const Json& spec, const char* min_key, const char* max_key,
                const std::string& where) {
    if (spec.contains(min_key) && size < spec.at(min_key).get<size_t>())
        invalid(where, std::string(min_key) + " = " + spec.at(min_key).dump());
    if (spec.contains(max_key) && size > spec.at(max_key).get<size_t>())
        invalid(where, std::string(max_key) + " = " + spec.at(max_key).dump());
}

// The two embedded input contracts use only local references and these
// Draft 2020-12 validation keywords. They provide all field names and bounds.
void validate(const Json& v, const Json& spec, const Json& root, const std::string& where) {
    if (spec.contains("$ref")) {
        const auto ref = spec.at("$ref").get<std::string>();
        validate(v, root.at(Json::json_pointer(ref.substr(1))), root, where);
        return;
    }
    if (spec.contains("oneOf")) {
        // MOVE and GUARD each have two disjoint target enums.
        if (v.is_object() && v.contains("type")) {
            for (const auto& branch : spec.at("oneOf")) {
                const auto& fields = branch.at("properties");
                if (fields.at("type").at("const") != v.at("type")) continue;
                bool applicable = true;
                for (const auto* key : {"move_target", "guard_target"}) {
                    if (!fields.contains(key) || !v.contains(key)) continue;
                    const auto ref = fields.at(key).at("$ref").get<std::string>();
                    const auto& choices = root.at(Json::json_pointer(ref.substr(1))).at("enum");
                    applicable = std::find(choices.begin(), choices.end(), v.at(key)) != choices.end();
                }
                if (applicable) { validate(v, branch, root, where); return; }
            }
        }
        invalid(where, "invalid action type or target: " + v.dump());
    }
    if (spec.contains("const") && v != spec.at("const"))
        invalid(where, "expected " + spec.at("const").dump());
    if (spec.contains("enum")) {
        const auto& choices = spec.at("enum");
        if (std::find(choices.begin(), choices.end(), v) == choices.end())
            invalid(where, "unexpected value " + v.dump());
    }
    if (!spec.contains("type")) return;
    const auto& type = spec.at("type");
    if (type == "object") {
        if (!v.is_object()) invalid(where, "expected an object");
        if (spec.contains("required")) {
            for (const auto& field : spec.at("required")) {
                const auto& key = field.get_ref<const std::string&>();
                if (!v.contains(key)) invalid(where, "missing field " + key);
            }
        }
        const auto& fields = spec.at("properties");
        for (const auto& [key, child] : v.items()) {
            if (!fields.contains(key)) invalid(where, "unknown field " + key);
            validate(child, fields.at(key), root, where + "." + key);
        }
    } else if (type == "array") {
        if (!v.is_array()) invalid(where, "expected an array");
        check_size(v.size(), spec, "minItems", "maxItems", where);
        for (size_t i = 0; i < v.size(); ++i)
            validate(v.at(i), spec.at("items"), root, where + "[" + std::to_string(i) + "]");
    } else if (type == "string") {
        if (!v.is_string()) invalid(where, "expected a string");
        const auto& str = v.get_ref<const std::string&>();
        // Parsed UTF-8 is valid. Each non-continuation byte starts one code point.
        const auto length = std::count_if(str.begin(), str.end(),
            [](unsigned char byte) { return (byte & 0xc0) != 0x80; });
        check_size(static_cast<size_t>(length), spec, "minLength", "maxLength", where);
        if (spec.contains("pattern")) {
            const auto& pattern = spec.at("pattern").get_ref<const std::string&>();
            thread_local std::map<std::string, std::regex> patterns;
            if (!std::regex_search(str, patterns.try_emplace(pattern, pattern).first->second))
                invalid(where, "string does not match " + pattern);
        }
    } else if (type == "integer") {
        if (!v.is_number()) invalid(where, "expected an integer");
        if (spec.contains("minimum") && integer_less(v, spec.at("minimum")))
            invalid(where, "below minimum " + spec.at("minimum").dump());
        if (spec.contains("maximum") && integer_less(spec.at("maximum"), v))
            invalid(where, "above maximum " + spec.at("maximum").dump());
    } else if (type == "boolean" && !v.is_boolean()) {
        invalid(where, "expected a boolean");
    }
}

NLOHMANN_DEFINE_TYPE_NON_INTRUSIVE_WITH_DEFAULT(Params, map_width, map_height, max_ticks,
    stop_on_last_faction_standing, initial_units_per_faction, max_units_per_faction,
    initial_energy, max_energy, vision_radius, signal_radius, signal_ttl, upkeep_cost,
    move_cost, harvest_cost, harvest_amount, attack_cost, attack_damage, kill_bounty,
    corpse_drop_max, broadcast_cost, reproduce_threshold, reproduce_cost, child_initial_energy,
    resource_cluster_count, max_cell_resource, regen_tile_threshold, regen_interval, regen_amount)

constexpr std::array<std::string_view, 8> actions{"IDLE","HARVEST","REPRODUCE","BROADCAST","ATTACK","MOVE","FOLLOW","GUARD"};
constexpr std::array<std::string_view, 6> operators{"LT","LTE","EQ","NEQ","GTE","GT"};
template<class Enum, size_t N>
Enum lookup(const std::array<std::string_view,N>& names, std::string_view value) {
    const auto it = std::find(names.begin(), names.end(), value);
    if (it == names.end()) throw std::invalid_argument("invalid enum: " + std::string(value));
    return static_cast<Enum>(it - names.begin());
}
} // namespace

Action action_id(std::string_view name) { return lookup<Action>(actions, name); }
std::string_view action_name(Action action) { return actions.at(static_cast<size_t>(action)); }
Condition::Condition(std::string_view m, std::string_view o, int32_t threshold)
    : metric(lookup<Metric>(metric_names, m)), op(lookup<Op>(operators,o)), value(threshold) {}

Json parse_json(std::string_view contents, const std::string& where) {
    if (contents.find('\0') != std::string_view::npos) invalid(where, "unexpected NUL byte");
    Json result = Json::parse(normalize_numbers(contents, where), nullptr, false);
    if (result.is_discarded()) invalid(where, "invalid JSON syntax");
    return result;
}

Faction compile_strategy(const Json& doc, const std::string& where) {
    static const Json schema = Json::parse(contracts::strategy_schema);
    validate(doc, schema, schema, where);
    const bool legacy = doc.at("schema_version") == "1.0.0";
    Faction faction{doc.at("id"), doc.at("name"), {}, {}};
    std::set<std::string> ids;
    for (const auto& row : doc.at("rules")) {
        Rule rule{};
        rule.id = row.at("id").get<std::string>();
        if (rule.id == "__newborn__" || rule.id == "__fallback_idle__") invalid(where, "reserved rule id " + rule.id);
        if (!ids.insert(rule.id).second) invalid(where, "duplicate rule id " + rule.id);
        rule.priority = row.at("priority");
        rule.weight = row.at("weight");
        auto conditions = [&](const Json& list) {
            std::vector<Condition> result;
            for (const auto& c : list) {
                result.emplace_back(c.at("metric").get_ref<const std::string&>(),
                    c.at("op").get_ref<const std::string&>(), c.at("value").get<int32_t>());
                if (legacy && result.back().metric >= SelfState) invalid(where, rule.id + ": v2 sensor");
            }
            return result;
        };
        rule.conditions = conditions(row.at("conditions"));
        if (legacy && (row.contains("condition_groups") || row.contains("set_state") || row.contains("set_reg")))
            invalid(where, rule.id + ": v2 fields require schema_version 2.0.0");
        if (row.contains("condition_groups"))
            for (const auto& group : row.at("condition_groups")) rule.groups.push_back(conditions(group));
        if (row.contains("set_state")) rule.next_state = row.at("set_state").get<int32_t>();
        if (row.contains("set_reg")) rule.next_reg = row.at("set_reg").get<int32_t>();
        const auto& action = row.at("action");
        rule.action = action_id(action.at("type").get_ref<const std::string&>());
        if (legacy && rule.action >= Action::FOLLOW) invalid(where, rule.id + ": v2 action");
        rule.follow_target = action.value("follow_target", "");
        rule.guard_target = action.value("guard_target", "");
        rule.move_target = action.value("move_target", "");
        rule.attack_target = action.value("attack_target", "");
        rule.signal_type = action.value("signal_type", "");
        faction.rules.push_back(std::move(rule));
    }
    return faction;
}

std::string migrate_strategy_text(std::string_view source) {
    Json strategy = parse_json(source, "strategy");
    compile_strategy(strategy, "strategy");
    if (strategy.at("schema_version") == "1.0.0") {
        strategy["schema_version"] = "2.0.0";
        for (auto& rule : strategy.at("rules")) {
            if (!rule.at("conditions").empty()) {
                rule["condition_groups"] = Json::array({rule.at("conditions")});
                rule["conditions"] = Json::array();
            }
        }
    }
    // generation has no contract upper bound. Preserve its validated numeric
    // token during migration even when it cannot fit in nlohmann's uint64.
    auto result = strategy.dump();
    if (!strategy.at("generation").is_number_float()) return result;
    size_t depth = 0;
    for (size_t i = 0; i < source.size(); ++i) {
        char ch = source[i];
        if (ch == '{' || ch == '[') ++depth;
        else if (ch == '}' || ch == ']') --depth;
        else if (ch == '"') {
            size_t start = i++;
            while (i < source.size() && source[i] != '"') {
                if (source[i] == '\\') ++i;
                ++i;
            }
            if (depth != 1) continue;
            const auto colon = source.find_first_not_of(" \t\r\n", i + 1);
            if (colon == source.npos || source[colon] != ':' ||
                Json::parse(source.substr(start,i-start+1)) != "generation") continue;
            const auto begin = source.find_first_not_of(" \t\r\n", colon + 1);
            const auto end = source.find_first_of(",} \t\r\n", begin);
            constexpr std::string_view key = "\"generation\":";
            const auto at = result.find(key) + key.size();
            result.replace(at,result.find_first_of(",}",at)-at,source.substr(begin,end-begin));
            break;
        }
    }
    return result;
}

static void check_params(const Params& p, const std::string& where) {
    if (p.initial_units_per_faction > p.max_units_per_faction)
        invalid(where, "initial_units_per_faction exceeds max_units_per_faction");
    if (p.initial_energy > p.max_energy) invalid(where, "initial_energy exceeds max_energy");
    if (p.child_initial_energy > p.reproduce_cost)
        invalid(where, "child_initial_energy exceeds reproduce_cost");
    if (p.child_initial_energy > p.max_energy)
        invalid(where, "child_initial_energy exceeds max_energy");
}

void validate_manifest(const Json& doc) {
    static const Json schema = Json::parse(contracts::batch_manifest_schema);
    validate(doc, schema, schema, "manifest");
    Params defaults;
    if (doc.contains("rules_params")) from_json(doc.at("rules_params"), defaults);
    check_params(defaults,"manifest.rules_params");
}

Json params_json(const Params& params) {
    Json result;
    to_json(result, params);
    return result;
}

Config parse_config(const Json& doc, const std::string& where) {
    static const Json schema = Json::parse(contracts::match_config_schema);
    validate(doc, schema, schema, where);
    Config cfg{};
    cfg.seed = doc.at("seed").get<uint64_t>();
    if (doc.contains("rules_params")) from_json(doc.at("rules_params"), cfg.p);
    check_params(cfg.p, where);
    return cfg;
}

void bind_faction(Config& cfg, Faction strategy, const Json& slot) {
    static constexpr std::array palette{
        "#2E86AB", "#D64933", "#2CA58D", "#F4A261", "#7B2CBF", "#E76F51"};
    strategy.color = slot.value("color_hint", palette.at(cfg.factions.size()));
    cfg.factions.push_back(std::move(strategy));
}

} // namespace arena
