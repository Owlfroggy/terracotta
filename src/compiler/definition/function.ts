import { ASTNode } from "../../ast/astNode.ts";
import { AtomicExpression, CallExpression, CallOrStartExpression, Expression } from "../../ast/expression.ts";
import { FunctionStatement } from "../../ast/statement.ts";
import { Action } from "../../df/actiondump.ts";
import { Type } from "../../typeProcessor/type.ts";
import type { TypeProcessor } from "../../typeProcessor/typeProcessor.ts";
import { expressionizeIfBlock, isIdentifier, valueToTCString } from "../../util/utils.ts";
import { CodeBlock } from "../codeBlock.ts";
import { EvaluationContext } from "../codeCompiler.ts";
import { CodeValue, EmptyValue, TangibleValue } from "../codeValue.ts";
import { Definition, DefinitionType, TypeStringifiable, UserDefinable } from "./base.ts";

export interface ParameterSignatureEntry {
    type: Type,
    name: string,
    optional: boolean,
    plural: boolean,
    description?: string,
}

export interface ParameterSignature {
    params: ParameterSignatureEntry[],
    name?: string,
    disallowSkips?: boolean,
}

export interface FunctionCallExtraInfo {
    /** If present, insert this value at the start of the arguments list */
    methodCallOf?: TangibleValue,
}

export function USE_DEFAULT_RETURN_TYPE(this: FunctionDefinition, args: Expression[], types: TypeProcessor) {
    return this.defaultReturnType
}

function EMPTY_COMPILE_BODY(): [CodeValue, CodeBlock[]] {
    return [new EmptyValue(), []];
}

type ReturnTypeGetter = (args: Expression[], types: TypeProcessor, methodCallOf?: Type) => Type;
type FunctionCompilationBody = (this: FunctionDefinition, args: CodeValue[], namedArgs: Map<AtomicExpression, [CodeValue, Expression]>, ctx: EvaluationContext, callNode: CallExpression | CallOrStartExpression, extraInfo?: FunctionCallExtraInfo) => [CodeValue, CodeBlock[]];
interface FunctionDefinitionFlags {
    /** 
     * If true, indicates that this named args should NOT be compiled into code values prior to 
     * calling def.compile() as this function handles that itself
     * 
     * If true, EmptyValue should be passed in for every CodeValue entry in the namedArgs map
     * */
    manuallyCompilesNamedArgs?: boolean,
    /** 
     * If set to true, return value vars should be added to the end of the args list as opposed to the start
     * */
    returnVarsAtEnd?: boolean,
    isProcess?: boolean,

    /**
     * This should only be true if this function exists in a way that can be dynamically 
     * accessed at runtime (via %var or some other equivalent method).
     * 
     * If true, `FunctionValue`s with this definition will be tangible
     */
    isReferenceable?: boolean,
    /**
     * If true, this definition does not reference a known function and instead serves as
     * a type that could be used to access any number of compatbile functions
     */
    isVirtual?: boolean,
    /**
     * If true, this function is custom-made by the user.
     * If `isVirtual` is true, this has no meaning (since you lose track of the original function)
     */
    isUserDefined?: boolean,


    // language server stuff
    /**
     * If true, don't semantically color this as a function
     * (used for functions like print and litem)
     */
    dontSemanticHighlight?: boolean,
};

export class FunctionDefinition extends Definition implements TypeStringifiable, UserDefinable {
    name: string;
    description?: string;
    signatures: ParameterSignature[] = [];
    
    
    defaultReturnType: Type = Type.void;
    getReturnType: ReturnTypeGetter = USE_DEFAULT_RETURN_TYPE;
    
    
    compile: FunctionCompilationBody = EMPTY_COMPILE_BODY;

    flags: FunctionDefinitionFlags = {};

    /** Is only used for language server purposes, the compiler should never touch this */
    action?: Action;

    // language server specific stuff
    /** If present, hide this function from autocomplete and show this deprecation message in signature help */
    deprecationMessage?: string;
    astNode?: FunctionStatement;
    autocompleteSortPrefix?: string;
    // TODO(namespaces): update everywhere that was checking for definition equality to use this key instead
    specialBehaviorKey?: string;

    constructor(name: string) {
        super(DefinitionType.FUNCTION);
        this.name = name;
    }

    /**
     * WARNING: Currently, clone.signatures will still point to the same array as this.signatures
     */
    clone(): FunctionDefinition {
        let c = new FunctionDefinition(this.name)
        c.description = this.description;
        c.signatures = this.signatures;
        c.defaultReturnType = this.defaultReturnType;
        c.getReturnType = this.getReturnType;
        c.compile = this.compile;
        c.flags = structuredClone(this.flags);
        c.action = this.action;
        c.deprecationMessage = this.deprecationMessage;
        c.autocompleteSortPrefix = this.autocompleteSortPrefix;
        c.specialBehaviorKey = this.specialBehaviorKey;
        return c;
    }

    withDescription(desc?: string): this {
        if (desc) this.description = desc;
        return this;
    }
    withReturnType(defaultType: Type, getterMethod?: ReturnTypeGetter): this {
        this.defaultReturnType = defaultType;
        if (getterMethod) this.getReturnType = getterMethod;
        return this;
    }
    withSignatures(signatures: ParameterSignature[]): this {
        this.signatures = signatures;
        return this;
    }
    withCompilationBody(body: FunctionCompilationBody): this {
        this.compile = body;
        return this;
    }
    withAction(action?: Action): this {
        if (action) this.action = action;
        return this;
    }

    withASTNode(astNode: FunctionStatement): this {
        this.astNode = astNode;
        return this;
    }
    withDeprecationMessage(message?: string): this {
        this.deprecationMessage = message;
        return this;
    }
    withAutocompleteSortPrefix(prefix?: string): this {
        this.autocompleteSortPrefix = prefix;
        return this;
    }
    withSpecialBehaviorKey(key: string): this {
        this.specialBehaviorKey = key;
        return this;
    }
    withFlags(flags: FunctionDefinitionFlags): this {
        this.flags = flags;
        return this;
    }

    toTypeString() {
        let keyword = this.flags.isProcess ? "process" : "function";
        if (!this.flags.isReferenceable || this.signatures.length != 1) 
            return keyword;
        let params = this.signatures[0].params;
        let paramsString = params.map(p => `${p.plural?'...':''}${isIdentifier(p.name) ? p.name : valueToTCString(p.name)}: ${p.type}${p.optional?'?':''}`).join(", ");
        let returnTypeString = this.defaultReturnType.matches(Type.void) ? "" : `[${this.defaultReturnType.toString()}]`;
        return `${keyword}(${paramsString})${returnTypeString}`
    }
}

/**
 * Normal compile() is what will be used in expressions and will output a number.
 * To get the raw if block, use compileIf()
 */
export class ConditionDefinition extends FunctionDefinition {
    /** Should always return an EmptyValue */
    compileIf: FunctionCompilationBody;

    /** 
     * `def`'s compile body should compile to something that ends with an if block (no brackets) and returns an empty value
     * 
     * `def` will be modified in-place!! 
     * 
     * Omit `expressionizedCompileBody()` for default behavior that converts most conditions
     */
    static convertFunctionDefinition(
        def: FunctionDefinition, 
        expressionizedCompileBody: FunctionCompilationBody = (args, namedArgs, ctx, callNode, extraInfo) => {
            let [item, code] = (def as ConditionDefinition).compileIf(args, namedArgs, ctx, callNode, extraInfo);
            return expressionizeIfBlock(code, ctx);
        }
    ): ConditionDefinition {
        Object.setPrototypeOf(def, ConditionDefinition.prototype)
        const casted = def as unknown as ConditionDefinition;
        casted.compileIf = casted.compile;
        casted.compile = expressionizedCompileBody;
        def.defaultReturnType = Type.num;
        return casted;
    }

    clone(): ConditionDefinition {
        let c = super.clone() as ConditionDefinition;
        Object.setPrototypeOf(c, ConditionDefinition.prototype)
        c.compileIf = this.compileIf;
        return c;
    }

    withCompilationBody(
        compileIfBody: FunctionCompilationBody, 
        expressionizedCompileBody: FunctionCompilationBody = (args, namedArgs, ctx, callNode, extraInfo) => {
            let [item, code] = this.compileIf(args, namedArgs, ctx, callNode, extraInfo);
            return expressionizeIfBlock(code, ctx);
        }
    ): this {
        this.compileIf = compileIfBody;
        this.compile = expressionizedCompileBody
        return this;
    }
}