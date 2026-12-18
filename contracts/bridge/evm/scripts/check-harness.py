#!/usr/bin/env python3
"""The symbolic proofs drive ProcessorPortalHarness, so it may differ from ProcessorPortalImpl only in
`_contentHash` and `_verifyCosign`. Compares the two contracts' selectors and storage (as slot,
offset, type: the raw layout names its contract and always differs), then reads the harness's AST:
it must inherit the portal directly and declare only a constructor that passes its parameters on
unchanged and the two overrides. `_contentHash`'s body is exactly HASH_BODY and names nothing but
its parameter and builtins; `_verifyCosign`'s is exactly COSIGN_BODY and names nothing but `SVM`,
which must be the constant in SVM_SOURCE at halmos's cheat-code address, typed as an interface with
only `createBool`. Reads build artifacts only, so run it after
`forge build --ast --extra-output storageLayout` in contracts/bridge/evm.
"""

import json
import re
import sys

PORTAL, HARNESS = "ProcessorPortalImpl", "ProcessorPortalHarness"
PORTAL_SOURCE = "src/ProcessorPortalImpl.sol"
SVM_SOURCE = "test/harness/Svm.sol"
ARTIFACTS = {
    PORTAL: "out/ProcessorPortalImpl.sol/ProcessorPortalImpl.json",
    HARNESS: "out/ProcessorPortalHarness.sol/ProcessorPortalHarness.json",
    "Svm": "out/Svm.sol/Svm.json",
}
# Whitespace-free: any other body could make the harness revert or diverge where no proof looks.
HASH_BODY = "{returnbytes32(uint256(keccak256(preimage))&type(uint248).max);}"
COSIGN_BODY = '{returnSVM.createBool("cosign");}'
SVM_ADDRESS = "0xF3993A62377BCd56AE39D773740A5390411E8BC9"


def artifact(name):
    with open(ARTIFACTS[name]) as f:
        return json.load(f)


def layout(a):
    return [(s["slot"], s["offset"], s["type"]) for s in a["storageLayout"]["storage"]]


def describe(node):
    return f"{node['nodeType']} {node.get('kind') or ''} {node.get('name') or ''}".strip()


def identifiers(node):
    if isinstance(node, dict):
        if node.get("nodeType") == "Identifier":
            yield node
        for v in node.values():
            yield from identifiers(v)
    elif isinstance(node, list):
        for v in node:
            yield from identifiers(v)


def body_text(ast, fn):
    start, length, _ = (int(x) for x in fn["body"]["src"].split(":"))
    with open(ast["absolutePath"], "rb") as f:
        return re.sub(r"\s+", "", f.read()[start : start + length].decode())


def hash_body_errors(ast, fn):
    errors = []
    if body_text(ast, fn) != HASH_BODY:
        errors.append(f"the harness _contentHash body is not exactly {HASH_BODY}")
    params = [p["id"] for p in fn["parameters"]["parameters"]]
    # Builtins have negative declaration ids, so a shadowing import or free function shows up here.
    foreign = [i["name"] for i in identifiers(fn["body"]) if i["referencedDeclaration"] not in params and i["referencedDeclaration"] >= 0]
    if foreign or fn["modifiers"] or fn["stateMutability"] != "pure":
        errors.append(f"the harness _contentHash must be pure, unmodified and name only its parameter and builtins: {foreign}")
    return errors


def svm_declaration_errors(declaration_id):
    """`SVM` must be SVM_SOURCE's file-level constant `Svm(SVM_ADDRESS)`, `Svm` an interface whose one
    member is `createBool(string) pure returns (bool)`: anything else could answer with code."""
    ast = artifact("Svm")["ast"]
    if ast["absolutePath"] != SVM_SOURCE:
        return [f"the Svm artifact is not built from {SVM_SOURCE}"]
    nodes = {n["id"]: n for n in ast["nodes"]}
    const = nodes.get(declaration_id)
    if not const or const["nodeType"] != "VariableDeclaration" or not const["constant"] or const["name"] != "SVM":
        return [f"SVM must resolve to the file-level constant in {SVM_SOURCE}"]
    value = const["value"]
    iface_id = const["typeName"]["pathNode"]["referencedDeclaration"]
    iface = nodes.get(iface_id)
    errors = []
    if (
        value["nodeType"] != "FunctionCall"
        or value["expression"].get("referencedDeclaration") != iface_id
        or [a.get("value") for a in value["arguments"]] != [SVM_ADDRESS]
    ):
        errors.append(f"SVM must be Svm({SVM_ADDRESS})")
    fns = [m for m in (iface or {}).get("nodes", [])]
    shape = [
        (f["name"], f["stateMutability"], [p["typeDescriptions"]["typeString"] for p in f["parameters"]["parameters"]],
         [p["typeDescriptions"]["typeString"] for p in f["returnParameters"]["parameters"]])
        for f in fns
        if f["nodeType"] == "FunctionDefinition"
    ]
    if not iface or iface.get("contractKind") != "interface" or len(fns) != 1 or shape != [
        ("createBool", "pure", ["string"], ["bool"])
    ]:
        errors.append("Svm must be an interface declaring only createBool(string) pure returns (bool)")
    return errors


def cosign_body_errors(ast, fn):
    errors = []
    if body_text(ast, fn) != COSIGN_BODY:
        errors.append(f"the harness _verifyCosign body is not exactly {COSIGN_BODY}")
    refs = [(i["name"], i["referencedDeclaration"]) for i in identifiers(fn["body"])]
    if [name for name, _ in refs] != ["SVM"]:
        errors.append(f"the harness _verifyCosign must name only SVM: {[name for name, _ in refs]}")
    else:
        errors += svm_declaration_errors(refs[0][1])
    if fn["modifiers"] or fn["stateMutability"] != "view":
        errors.append("the harness _verifyCosign must be view and unmodified")
    return errors


def harness_shape_errors(ast):
    [contract] = [n for n in ast["nodes"] if n.get("nodeType") == "ContractDefinition" and n["name"] == HARNESS]
    errors = []
    bases = [b["baseName"] for b in contract["baseContracts"]]
    # A name can be rebound by a different import, so the base must resolve to the portal's own file.
    portal_ids = {
        alias["foreign"]["referencedDeclaration"]
        for n in ast["nodes"]
        if n["nodeType"] == "ImportDirective" and n["absolutePath"] == PORTAL_SOURCE
        for alias in n["symbolAliases"]
        if alias["foreign"]["name"] == PORTAL
    }
    if [b["name"] for b in bases] != [PORTAL] or bases[0]["referencedDeclaration"] not in portal_ids:
        errors.append(f"the harness must inherit exactly {PORTAL}, imported from {PORTAL_SOURCE}")
    members = contract["nodes"]
    ctors = [m for m in members if m["nodeType"] == "FunctionDefinition" and m["kind"] == "constructor"]
    def named(name):
        return [m for m in members if m["nodeType"] == "FunctionDefinition" and m["kind"] == "function" and m["name"] == name]

    hashes, cosigns = named("_contentHash"), named("_verifyCosign")
    others = [describe(m) for m in members if m not in ctors and m not in hashes and m not in cosigns]
    if others:
        errors.append("the harness declares more than a constructor, _contentHash and _verifyCosign: " + ", ".join(others))
    if len(ctors) != 1 or len(hashes) != 1 or len(cosigns) != 1:
        errors.append("the harness must declare exactly one constructor, one _contentHash and one _verifyCosign")
        return errors
    errors += hash_body_errors(ast, hashes[0])
    errors += cosign_body_errors(ast, cosigns[0])
    ctor = ctors[0]
    params = [p["name"] for p in ctor["parameters"]["parameters"]]
    mods = ctor["modifiers"]
    forwarded = (
        len(mods) == 1
        and mods[0]["modifierName"]["name"] == PORTAL
        and [(a["nodeType"], a.get("name")) for a in mods[0].get("arguments") or []]
        == [("Identifier", p) for p in params]
    )
    if not forwarded or ctor["body"]["statements"]:
        errors.append(f"the harness constructor must pass ({', '.join(params)}) to {PORTAL} unchanged and do nothing else")
    return errors


def main():
    portal, harness = artifact(PORTAL), artifact(HARNESS)
    errors = []
    if portal["methodIdentifiers"] != harness["methodIdentifiers"]:
        errors.append("the harness's external selectors differ from the portal's")
    if layout(portal) != layout(harness):
        errors.append("the harness's storage layout differs from the portal's")
    errors += harness_shape_errors(harness["ast"])
    for e in errors:
        print(f"::error::{e}")
    if not errors:
        print(f"{HARNESS} matches {PORTAL} but for _contentHash and _verifyCosign")
    return 1 if errors else 0


if __name__ == "__main__":
    sys.exit(main())
