import { DFCodeblockName } from "../../df/constants.ts";
import { Type } from "../../typeProcessor/type.ts";
import { validateArguments } from "../../util/argValidation.ts";
import { ActionBlock, CodeBlock } from "../codeBlock.ts";
import { EmptyValue, MissingValue } from "../codeValue.ts";
import { ConditionDefinition, FunctionDefinition } from "../definition/function.ts";
import { NamespaceDefinition } from "../definition/namespace.ts";

// const PLURAL = "plural";
export const NAMESPACE_REFLECTION_METHODS: [identifier: string, def: FunctionDefinition][] = [
    // getMembers(ns: namespace)
    ["getMembers", new FunctionDefinition("getMembers")
        .withSignatures([{
            params: [{name: "ns", type: Type.namespace(NamespaceDefinition.ACCEPTS_ANYTHING), optional: false, plural: false}]
        }])
        .withReturnType(Type.list(Type.str))
        .withDescription("Returns the names of all members in `ns`")
        .withCompilationBody(function (args, namedArgs, ctx, callNode, extraInfo) {
            if (validateArguments(args, callNode, this.signatures, ctx) == null) 
                return [new MissingValue(callNode), []];
            let namespaceArg = args[0];
            let code: CodeBlock[] = [];
            let namespaceDef = ctx.compiler.namespaceDefFromCodeValue(namespaceArg,code,ctx.tvp,namespaceArg.astNode ?? callNode);
            if (!namespaceDef) {
                return [new MissingValue(),code];
            }
            if (!namespaceDef.schema) {
                ctx.reportError(namespaceArg.astNode ?? callNode, "getMembers only works on namespaces that define schemas");
                return [new MissingValue(),code];
            }
            return [ctx.compiler.getNamespaceKeys(namespaceDef,callNode), code];
        })
    ],
    // TOOD(namespaces): let this take advantage of ListContainsValue's tag
    // hasMember(ns: namespace, member: string)
    ["hasMember", ConditionDefinition.convertFunctionDefinition(new FunctionDefinition("hasMember")
        .withSignatures([{
            params: [
                {name: "ns", type: Type.namespace(NamespaceDefinition.ACCEPTS_ANYTHING), optional: false, plural: false},
                {name: "member", type: Type.str, optional: false, plural: false},
            ]
        }])
        .withDescription("Checks if `ns` has a member named `member`")
        .withCompilationBody(function (args, namedArgs, ctx, callNode, extraInfo) {
            if (validateArguments(args, callNode, this.signatures, ctx) == null) 
                return [new MissingValue(callNode), []];
            let namespaceArg = args[0];
            let code: CodeBlock[] = [];
            let namespaceDef = ctx.compiler.namespaceDefFromCodeValue(namespaceArg,code,ctx.tvp,namespaceArg.astNode ?? callNode);
            if (!namespaceDef || !args[1]?.isTangible()) {
                return [new MissingValue(),code];
            }
            if (!namespaceDef.schema) {
                ctx.reportError(namespaceArg.astNode ?? callNode, "hasMember only works on namespaces that define schemas");
                return [new MissingValue(),code];
            }
            let keysVar = ctx.compiler.getNamespaceKeys(namespaceDef,callNode);
            code.push(new ActionBlock(DFCodeblockName.IF_VARIABLE,{
                action: "ListContains",
                args: [keysVar, args[1]]
            }))
            return [new EmptyValue(), code];
        })
    )]
];