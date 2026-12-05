# Embed the authoritative input schemas so the binary can run without the source tree.
set(arena_contract_dir "${CMAKE_CURRENT_LIST_DIR}/../contracts")
foreach(contract IN ITEMS match_config strategy batch_manifest)
    set(contract_path "${arena_contract_dir}/${contract}.schema.json")
    set_property(DIRECTORY APPEND PROPERTY CMAKE_CONFIGURE_DEPENDS "${contract_path}")
    file(READ "${contract_path}" contract_text)
    string(APPEND arena_contracts_cpp
        "inline constexpr char ${contract}_schema[] = R\"arena_schema(${contract_text})arena_schema\";\n")
endforeach()
file(GENERATE OUTPUT "${CMAKE_CURRENT_BINARY_DIR}/generated/config_contracts.hpp"
    CONTENT "#pragma once\nnamespace arena::contracts {\n${arena_contracts_cpp}}\n")
