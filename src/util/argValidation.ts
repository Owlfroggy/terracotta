import { ASTNode } from "../ast/astNode.ts";
import { AccessExpression, BinaryExpression, CallExpression, CallOrStartExpression, Expression } from "../ast/expression.ts";
import { TokenType } from "../ast/token.ts";
import { EvaluationContext } from "../compiler/codeCompiler.ts";
import { BucketVariableValue, CodeValue, MissingValue, TangibleValue, VariableValue } from "../compiler/codeValue.ts";
import { ParameterSignature, ParameterSignatureEntry } from "../compiler/definition/function.ts";
import { getImprovedErrorNode } from "../error/errorUtils.ts";
import { Type } from "../typeProcessor/type.ts";
import { binaryIsNamedArgument } from "./astUtils.ts";
import { getIntangibilityError, ps } from "./utils.ts";

/** @returns an array where the index represents an argument's index and the value represents 
 * the index of the parameter it corresponds to
 * 
 * -1 means this argument is a tag/named arg */
export function matchArgsToParams(args: Expression[], argTypes: Type[], signature: ParameterSignature): number[] {
    let out: number[] = []
    let argIndex = 0;
    let paramIndex = 0;

    function handleTags() {
        let arg = args[argIndex];
        while (arg && arg instanceof BinaryExpression && arg.operator.type == TokenType.EQUALS) {
            out.push(-1);
            argIndex++;
            arg = args[argIndex];
        }
    }

    function consumeArg() {
        out.push(paramIndex);
        argIndex++;
        handleTags();
    }
    
    let lastSkippableOptional: number;
    let lastType = signature.params[signature.params.length-1]?.type ?? Type.any;
    for (lastSkippableOptional = signature.params.length-1; lastSkippableOptional >= 0; lastSkippableOptional--) {
        if (!signature.params[lastSkippableOptional].type.matches(lastType)) {
            break;
        }
    }

    handleTags();

    for (paramIndex = 0; paramIndex < signature.params.length && argIndex < argTypes.length; paramIndex++) {
        let p = signature.params[paramIndex];
        // plural special behavior
        if (p.plural && (!argTypes[argIndex].matches(Type.any) || paramIndex == signature.params.length-1)) {
            // consume args that match this type OR any args if this plural is the last param
            let consumed = 0;
            while (argIndex < argTypes.length && (argTypes[argIndex].matches(p.type) || paramIndex == signature.params.length-1)) {
                consumeArg();
                consumed++;
            }
            // always consume at least one argument if this is required
            if (consumed == 0 && !p.optional) consumeArg();
        } 
        // optional special behavior
        else if (p.optional && !argTypes[argIndex].matches(Type.any) && !argTypes[argIndex].isAssignableTo(p.type) && paramIndex <= lastSkippableOptional) {
            let canSkip = false;
            // only skip this param if there's a later param which matches this arg AND if this signature allows skips
            for (let i = paramIndex + 1; i < signature.params.length; i++) {
                if (!signature.disallowSkips && argTypes[argIndex].isAssignableTo(signature.params[i].type)) {
                    canSkip = true;
                    break;
                }
            }
            if (!canSkip) consumeArg();
        } 
        // default behavior
        else {
            consumeArg();
        }
    }

    return out;
}

/** does NOT do anything with tags */
export interface ArgValidationFlags  {
    allowNamedArgs?: boolean,
}
export function validateArguments(args: CodeValue[], callNode: CallExpression | CallOrStartExpression, signatures: ParameterSignature[], ctx: EvaluationContext, flags: ArgValidationFlags = {}): ParameterSignature | null {
    if (signatures.length == 0) signatures = [{params: []}];
    let argTypes = args.map(v => v.getType(ctx.types));

    let workingSignatures: ParameterSignature[] = [];
    let signatureErrors: Map<ParameterSignature, [ASTNode, string][]> = new Map();

    // when calling an access chain, only highlight the last function's name in errors
    let calleeErrorNode = getImprovedErrorNode(callNode);

    //let positionalArgCount = argExpressions.filter(arg => !(arg instanceof BinaryExpression && arg.operator.type == TokenType.EQUALS)).length;
    for (const sig of signatures) {
        let errors: [ASTNode, string][] = [];
        signatureErrors.set(sig, errors);
        let argExpressions = (
            callNode.args.elements
            .filter(v => {
                if (v instanceof BinaryExpression && binaryIsNamedArgument(v, callNode)) {
                    if (!flags.allowNamedArgs) errors.push([v, `Named arguments are not allowed here`]);
                    return false;
                } else {
                    return true;
                }
            })
        );
        let argsToParams = matchArgsToParams(argExpressions, argTypes, sig);

        let tooManyArguments = false;
        let unfilledRequiredParams: Set<ParameterSignatureEntry> = new Set();
        for (const p of sig.params) if (!p.optional) unfilledRequiredParams.add(p);
        
        let argIndex;
        let argValueIndex = 0;
        for (argIndex = 0; argIndex < argExpressions.length; argIndex++) {
            let argValue = args[argValueIndex];
            let param = sig.params[argsToParams[argIndex]];
            if (!param) {
                tooManyArguments = true;
                break;
            };
            if (argValue instanceof MissingValue) {
                // dont error for missing values
            }
            else if (!(argValue.isTangible())) {
                errors.push([argExpressions[argIndex],getIntangibilityError(argValue.getType(ctx.types), "passed to functions")]);
            }
            else if (param.type.matches(Type.var) && !((argValue instanceof VariableValue && !argValue.isTempVar) || argValue instanceof BucketVariableValue)) {
                errors.push([argExpressions[argIndex],`Expected a standalone variable for parameter '${param.name}'`]);
            }
            else if (
                // never throw invalid type error if the param accepts everything
                !param.type.matches(Type.any) 
                && !(
                    // accept the actual stated type
                    argTypes[argIndex].isAssignableTo(param.type)
                    // accept lists of the param type if this param is plural
                    || param.plural && argTypes[argIndex].isAssignableTo(Type.list(param.type))
                )
                // dont throw another error if this value has itself already thrown an error
                && !(argValue instanceof MissingValue)) 
            {
                errors.push([argExpressions[argIndex], `Expected ${param.type} for parameter '${param.name}', got ${argTypes[argIndex]}`]);
            }
            unfilledRequiredParams.delete(param);
            argValueIndex++;
        }

        if (tooManyArguments) {
            errors.push([calleeErrorNode, `Too many arguments. Expected ${sig.params.length} argument${ps(args.length)} but got ${args.length}`]);
            continue;
        }
        else if (unfilledRequiredParams.size > 0) {
            let msg = (
                (unfilledRequiredParams.size == 1
                    ? `Too few arguments. 1 parameter requires a value but is not assigned one:\n    `
                    : `Too few arguments. ${unfilledRequiredParams.size} parameters require a value but are not assigned one:\n    `
                )
                + [...unfilledRequiredParams.values().map(p => `'${p.name}' requires type '${p.type.name}'`)].join("\n    ")
            );
            errors.push([calleeErrorNode, msg])
        }

        if (errors.length == 0) workingSignatures.push(sig);
    }

    if (workingSignatures.length == 0) {
        // if there are multiple signatures, report the errors on the
        // callee itself so a cleaner breakdown can be provided
        if (signatures.length > 1) {
            ctx.reportError(
                calleeErrorNode,
                `Given arguments list (${argTypes.map(t => t.name).join(", ")}) does not match any of this function's signatures, a detailed breakdown is below:\n\n`
                + [...signatureErrors.entries().map(
                    ([sig, errors]) => {
                        return (
                            `Signature (${sig.params.map(p => p.name + ": " + p.type.name).join(", ")}) had ${errors.length} error${ps(errors.length)}:\n`
                            + errors.map(([node, error]) => "- "+error).join("\n")
                        );
                    }
                )].join("\n\n")
            );
        }
        // if there's only one signature, report errors where they appear for convenience
        else {
            for (const [callNode, message] of signatureErrors.get(signatures[0])!){ 
                ctx.reportError(callNode, message);
            }
        }
        return null;
    }

    // return the longest signature which works
    let longestSig: ParameterSignature = workingSignatures[0];
    for (let sig of workingSignatures) {
        if (sig.params.length > longestSig.params.length) {
            longestSig = sig;
        }
    }
    return longestSig;
}