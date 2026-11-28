#include "config.hpp"
#include "config_contracts.hpp"

#include <algorithm>
#include <array>
#include <fstream>
#include <iterator>
#include <regex>
#include <set>
#include <stdexcept>
#include <string_view>

namespace arena {
namespace {

std::string path_text(const std::filesystem::path& path) {
    const auto utf8 = path.u8string();
    return {utf8.begin(), utf8.end()};
}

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

Json read_json(const std::filesystem::path& path) {
    const auto where = path_text(path);
    std::ifstream input(path, std::ios::binary);
    if (!input) throw std::ios_base::failure("cannot open " + where);
    input.exceptions(std::ios::badbit);
    std::string contents{std::istreambuf_iterator<char>(input), std::istreambuf_iterator<char>()};
    if (contents.find('\0') != std::string::npos) invalid(where, "unexpected NUL byte");
    try {
        return Json::parse(normalize_numbers(contents, where));
    } catch (const Json::exception& e) {
        invalid(where, e.what());
    }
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
        size_t matches = 0;
        for (const auto& branch : spec.at("oneOf")) {
            try {
                validate(v, branch, root, where);
                ++matches;
            } catch (const std::invalid_argument&) {
                // Other variants may accept this action.
            }
        }
        if (matches != 1)
            invalid(where, "invalid action type or target fields: " + v.dump());
        return;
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
        if (spec.contains("pattern") &&
            !std::regex_search(str, std::regex(spec.at("pattern").get<std::string>())))
            invalid(where, "string does not match " + spec.at("pattern").dump());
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

Faction load_faction(const std::filesystem::path& path, const std::string& color) {
    static const Json schema = Json::parse(contracts::strategy_schema);
    const Json doc = read_json(path);
    const auto where = path_text(path);
    validate(doc, schema, schema, where);
    Faction faction{doc.at("id"), doc.at("name"), color, {}};
    std::set<std::string> ids;
    for (const auto& row : doc.at("rules")) {
        Rule rule{};
        rule.id = row.at("id").get<std::string>();
        if (!ids.insert(rule.id).second) invalid(where, "duplicate rule id " + rule.id);
        rule.priority = row.at("priority");
        rule.weight = row.at("weight");
        for (const auto& c : row.at("conditions"))
            rule.conditions.push_back({c.at("metric"), c.at("op"), c.at("value")});
        const auto& action = row.at("action");
        rule.action = action.at("type").get<std::string>();
        rule.move_target = action.value("move_target", "");
        rule.attack_target = action.value("attack_target", "");
        rule.signal_type = action.value("signal_type", "");
        faction.rules.push_back(std::move(rule));
    }
    return faction;
}

} // namespace

Json params_json(const Params& params) {
    Json result;
    to_json(result, params);
    return result;
}

Config load_config(const std::filesystem::path& path) {
    static const Json schema = Json::parse(contracts::match_config_schema);
    static constexpr std::array palette{
        "#2E86AB", "#D64933", "#2CA58D", "#F4A261", "#7B2CBF", "#E76F51"};
    const auto where = path_text(path);
    const auto doc = read_json(path);
    validate(doc, schema, schema, where);
    Config cfg{};
    cfg.input_paths.push_back(path);
    cfg.seed = doc.at("seed").get<uint64_t>();
    if (doc.contains("rules_params")) from_json(doc.at("rules_params"), cfg.p);
    const auto& p = cfg.p;
    if (p.initial_units_per_faction > p.max_units_per_faction)
        invalid(where, "initial_units_per_faction exceeds max_units_per_faction");
    if (p.initial_energy > p.max_energy) invalid(where, "initial_energy exceeds max_energy");
    if (p.child_initial_energy > p.reproduce_cost)
        invalid(where, "child_initial_energy exceeds reproduce_cost");
    if (p.child_initial_energy > p.max_energy)
        invalid(where, "child_initial_energy exceeds max_energy");
    for (const auto& f : doc.at("factions")) {
        const auto& ref = f.at("strategy_path").get_ref<const std::string&>();
        if (ref.find('\0') != std::string::npos)
            throw std::ios_base::failure("strategy_path contains a null character");
        const auto strategy = std::filesystem::path(std::u8string(ref.begin(), ref.end()));
        const auto resolved = path.parent_path() / strategy;
        cfg.input_paths.push_back(resolved);
        cfg.factions.push_back(load_faction(resolved,
            f.value("color_hint", palette.at(cfg.factions.size()))));
    }
    return cfg;
}

} // namespace arena
