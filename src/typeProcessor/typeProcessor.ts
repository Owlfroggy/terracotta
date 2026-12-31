import { ASTNode, RootNode } from "../ast/astNode.ts";
import { AccessExpression, AtomicExpression, BinaryExpression, BracketedAccessExpression, CallExpression, ChunkExpression, DictionaryEntryExpression, DictionaryExpression, DictionaryTypeExpression, Expression, FunctionTypeExpression, GroupExpression, ListExpression, MissingExpression, NamespacePathExpression, NamespaceTypeExpression, SelectionExpression, TypecastExpression, TypeExpression, UnaryPrefixExpression, VariableExpression } from "../ast/expression.ts";
import { AssignmentStatement, ExpressionStatement, ForStatement, FunctionStatement, RepeatStatement, PerSelectedStatement, Statement, IfStatement, WhileStatement, DeclareStatement, NamespaceStatement, NamespaceVariableStatement, ImportStatement, SchemaStatement } from "../ast/statement.ts";
import { Token, TokenType } from "../ast/token.ts";
import { ErrorType, TCError, TCNodeError } from "../error/error.ts";
import { Operations } from "../compiler/operations.ts";
import { DictTypeData, FuncTypeData, ListTypeData, MultiValueTypeData, NamespaceTypeData, Type, TypeConstructor, VarTypeData } from "./type.ts";
import { getTagsAndArgTypes, ps, tcParseNumber } from "../util/utils.ts";
import { BUILTIN_NAMESPACE_DEFAULT_STATES, FILTER_ACTIONS, REPEAT_ACTIONS, SELECT_ACTIONS } from "../compiler/namespace/builtins.ts";
import { isForLoopActionCall } from "../util/astUtils.ts";
import { GLOBAL_SCOPE_INJECTIONS } from "../compiler/namespace/globalScopeInjections.ts";
import { COMPILE_START_PROCESS, COMPILE_CALL_FUNCTION } from "../compiler/namespace/compileCallFunction.ts";
import { DFCodeblockName } from "../df/constants.ts";
import { BooleanOperation } from "../compiler/booleanOperation.ts";
import { actions } from "../df/actiondump.ts";
import { commentsToDocumentation } from "../ast/documenter.ts";
import { FunctionDefinition, ParameterSignature, ParameterSignatureEntry } from "../compiler/definition/function.ts";
import { Definition } from "../compiler/definition/base.ts";
import { NamespaceDefinition } from "../compiler/definition/namespace.ts";
import { ValueDefinition } from "../compiler/definition/value.ts";
import { VariableValue } from "../compiler/codeValue.ts";
import { NamespaceVariableDefinition } from "../compiler/definition/namespaceVariable.ts";
import { slog } from "../languageServer/logging.ts";
import { SegmentPCode } from "../pcode/pcode.ts";
import { stat } from "@std/fs/unstable-stat";
import { SignatureHelpRequest } from "vscode-languageserver";
import { getNamespaceMemberType } from "../compiler/namespace/utils.ts";
import { getImprovedErrorNode } from "../error/errorUtils.ts";

export enum VariableScope {
    SAVED,
    GLOBAL,
    LOCAL,
    LINE,
};
/** earlier in the array means higher priority */
const SCOPE_PRIORITY = [VariableScope.LINE, VariableScope.LOCAL, VariableScope.GLOBAL, VariableScope.SAVED]

type Requirement = {item: VariableId | string, atPos: number};

export interface VariableEntry {
    id: VariableId,
    solved: boolean,
    type: Type | null,
    requirements: Requirement[], 
    valueExpression: Expression | null,
    forLoopVarPos?: number, 
    assignmentVarPos?: number,
    /** Set this to -1 to be available regardless of position */
    effectiveBeyondPosition: number
    description?: string,
    astNode?: ASTNode,
}

// this function is bad but i dont care
export function isVariableEntry(obj): obj is VariableEntry {
    return (
        obj instanceof Object
        && 'id' in obj
        && 'solved' in obj
        && 'type' in obj
        && 'requirements' in obj
        && 'valueExpression' in obj
        && 'effectiveBeyondPosition' in obj
    )
}

export class EnvironmentFrame {
    /** An empty environment frame with no variables for evaluating expressions in a vacuum */
    static readonly DUMMY = new EnvironmentFrame(null, null)

    // public knownTypes: Map<VariableId, Type[]> = new Map();
    // public unsolvedTypes: Map<VariableId, {requirements: Requirement[], expression: Expression}> = new Map();
    variables: Map<string, Map<VariableScope, VariableEntry[]>> = new Map();
    imports: Map<string, Definition> = new Map();
    importStatements: ImportStatement[] = [];

    children: Map<RootNode | ChunkExpression, EnvironmentFrame> = new Map();

    
    constructor(
        public astNode: RootNode | ChunkExpression | null,
        public parent: EnvironmentFrame | null,
        public namespace: NamespaceDefinition | null = null
    ) {}

    registerVariable({
        id,
        description,
        type = null,
        effectiveBeyondPosition,
        requirements = [],
        valueExpression = null,
        forLoopVarPos,
        assignmentVarPos,
        astNode,
    }: {
        id: VariableId;
        type?: Type | null;
        effectiveBeyondPosition: number;
        requirements?: Requirement[];
        valueExpression?: Expression | null;
        forLoopVarPos?: number;
        assignmentVarPos?: number;
        description?: string,
        astNode?: ASTNode;
    }) {
        // don't let line variables be registered to the global frame
        if (id.scope == VariableScope.LINE && this.parent == null) {
            return;
        }

        let entry: VariableEntry = {
            id: id,
            solved: type != null,
            type: type,
            requirements: requirements,
            valueExpression: valueExpression,
            forLoopVarPos: forLoopVarPos,
            assignmentVarPos: assignmentVarPos,
            effectiveBeyondPosition: effectiveBeyondPosition,
            description: description,
            astNode: astNode,
        }
        // TODO: update all these to use the new util function (im too lazy rn)
        if (!this.variables.has(id.name)) this.variables.set(id.name, new Map());
        let nameLayer = this.variables.get(id.name)!;
        if (!nameLayer.has(id.scope)) nameLayer.set(id.scope, []);
        let scopeLayer = nameLayer.get(id.scope)!;
        scopeLayer.push(entry);
    }

    /**
     * @param variable If a VariableID is passed in, only that scope will be considered. 
     * If a string is passed in, all variables with that name and any scope will be considered
     * @returns VariableEntry if this variable is present and unconflicted on any scope at or above this frame
     */
    getVariableEntry(variable: VariableId | string, atPos: number, flags: {requireASTNode?: boolean, requireDescription?: boolean} = {}): VariableEntry | null {
        let frame = this;
        let name: string;
        let scope: VariableScope | null;
        if (variable instanceof VariableId) {
            name = variable.name;
            scope = variable.scope;
        } else {
            name = variable;
            scope = null;
        }

        if (this.variables.has(name)) {
            let varLayer = this.variables.get(name)!;

            let tryEntries = (scope: VariableScope) => {
                let entries = varLayer.get(scope)!;
                if (!entries || entries.length == 0) return null; 

                if (this.parent == null) {
                    // if in the global context, consider all variables with multiple definitions unknown
                    // and also don't take positions into account
                    if (varLayer.get(scope)?.length == 1)
                        return varLayer.get(scope)![0];
                } else {
                    // otherwise, go through all definitions to get the latest one that fulfills atPos
                    let i;
                    for (i = entries.length-1; i >= 0; i--) {
                        if (
                            entries[i].effectiveBeyondPosition < atPos
                            && !(flags.requireASTNode && entries[i].astNode == undefined)
                            && !(flags.requireDescription && entries[i].description == undefined)
                        ) break;
                    }

                    if (
                        i != -1 
                    ) {
                        return entries[i];
                    } else {
                        return null;
                    }
                }
                return null;
            }

            if (scope == null) {
                for (const scope of SCOPE_PRIORITY) {
                    let entry = tryEntries(scope);
                    if (entry) return entry;
                }
            } else {
                // let allEntries = varLayer.get(scope);
                // let i = 0;
                // while (allEntries[i].effectiveBeyondPosition < )
                let entry = tryEntries(scope);
                if (entry) return entry;
            }
        }
        // if this scope couldn't decide on a type, try the next scope up
        if (this.parent == null) {
            // if this is the global scope that means this
            // variable could not be evaluated on any level
            return null;
        } else {
            return this.parent.getVariableEntry(variable, atPos, flags);
        }
    }

    /**
     * @param variable If a VariableID is passed in, only that scope will be considered. 
     * If a string is passed in, all variables with that name and any scope will be considered
     * @returns Type.unknown unless this variable is present and unconflicted on any scope at or above this frame
     */
    getVariableType(variable: VariableId | string, atPos: number): Type {
        let entry = this.getVariableEntry(variable, atPos);
        if (entry == null) return Type.unknown;
        return entry.type ?? Type.unknown;
    }

    /** 
     * Gets the lowest-down namespace that this environment frame is a part of 
     * Takes the namespaces of ancestor frames into account
     * */
    getRelevantNamespace(): NamespaceDefinition {
        let frame: EnvironmentFrame | null = this;
        while (frame != null) {
            if (frame.namespace) return frame.namespace;
            frame = frame.parent;
        }
        throw new Error("envframe.getRelevantNamespace() somehow found nothing. Is this frame somehow detached from the global namespace?")
    }

    /** Will return the entry list for every scope,name combination that exists WITHIN THIS FRAME!! 
     * 
     * This will NOT look in child or parent frames.
     */
    *entryLists(): IterableIterator<[VariableId, VariableEntry[]]> {
        for (const [name, scopeLayer] of this.variables.entries()) {
            for (const [scope, allEntries] of scopeLayer.entries()) {
                yield [VariableId.get(scope, name), allEntries];
            }
        }
    }

    addChild(astNode: RootNode | ChunkExpression): EnvironmentFrame {
        let child = new EnvironmentFrame(astNode, this);
        this.children.set(astNode, child);
        return child;
    }

    toString(): string {
        let vars: string[] = [];
        for (const [id, entries] of this.entryLists()) {
            let strEntries: string[] = entries.map(e => {
                let requirements = e.requirements.map(r => `${r.atPos}>${r.item}`).join(", ");
                return `[${e.solved ? "√" : "X"} ${e.type?.toString() ?? 'unknown'} @${e.effectiveBeyondPosition} req:(${requirements}) exp:${e.valueExpression ? e.valueExpression.constructor.name : ''} ${e.description != undefined ? "desc:'"+e.description+"'" : ""}]`
            });
            vars.push(`${id} -> ${strEntries.join(",  ")}`)
        }

        let childrenString = "[]";
        if (this.children.size > 0) {
            let children: string[] = [];
            for (const [node, child] of this.children.entries()) {
                children.push(child.toString().split("\n").join("\n    "));
            }
            childrenString = "[\n    "+children.join("\n    ")+"\n  ]";
        }

        return `FRAME FOR ${this.astNode?.parent ?? "GLOBAL"} {\n  variables: {\n    ${vars.join("\n    ")}\n  }\n  children: ${childrenString}\n}`;
    }
}

export class VariableId {
    // TODO: when everything goes incremental, make sure this doesn't leak memory
    private static cache: Map<VariableScope, {[key: string]: VariableId}> = new Map();

    constructor(
        public scope: VariableScope,
        public name: string,
    ) {}

    public static get(scope: VariableScope, name: string): VariableId {
        let existingId = this.cache.get(scope)?.[name];
        if (existingId) return existingId;
        let newId = new VariableId(scope, name);
        if (!this.cache.has(scope)) this.cache.set(scope, {});
        this.cache.get(scope)![name] = newId;
        return newId;
    }

    public static fromExpression(expression: VariableExpression): VariableId {
        return this.get(VariableScope[TokenType[expression.scope.type]], expression.name.value);
    }

    toString(): string {
        return `${VariableScope[this.scope]}'${this.name}'`
    }
}

export class TypeProcessor {
    errors: TCError[] = [];
    globalNamespace: NamespaceDefinition = new NamespaceDefinition("#ROOT", null).withFlags({isRoot: true});
    globalFrame: EnvironmentFrame = new EnvironmentFrame(null,null, this.globalNamespace);
    framesByASTNode: Map<ASTNode, EnvironmentFrame> = new Map();

    globalFunctions: { [identifier: string]: FunctionDefinition[] } = {};
	globalProcesses: { [identifier: string]: FunctionDefinition[] } = {};

    /** Boolean layer of this map: true = is process, false = is function*/
    // TODO: this probably slowly leaks memory in the language server
    fallbackCallOrStartDefs: Map<boolean, Map<string, FunctionDefinition>> = new Map([
        [true, new Map()],
        [false, new Map()],
    ]);

    expressionTypeCache: Map<Expression, Map<EnvironmentFrame, Type>> = new Map();

    constructor() {
        // initialize default namespaces
        for (const [identifier, data] of Object.entries(BUILTIN_NAMESPACE_DEFAULT_STATES)) {
            this.globalNamespace.addMember(
                identifier, 
                new NamespaceDefinition(identifier,data.nameFunction)
                    .addMembersFromEntries(data.members,true)
                    .withFlags({isClosed: true, isType: data.isType})
            );
        }
        // global namespace injections
        for (const [identifier, member] of Object.entries(GLOBAL_SCOPE_INJECTIONS)) {
            this.globalNamespace.addMember(identifier,member.clone());
        }
    }

    reportError(node: ASTNode, error: string) {
       this.errors.push(new TCNodeError(
            node,
            ErrorType.TYPE_PROCESSOR,
            error
        ));
    }

    genericizeType(type: Type): Type {
        if (type.matches(Type.dict)) {
            return Type.dict(Type.any);
        } else if (type.matches(Type.list)) {
            return Type.list(Type.any);
        }
        return type;
    }

    /** genericizes dict and list type inference */
    genericizeBasedOnExpression(type: Type, expr: Expression): Type {
        if (
            expr instanceof DictionaryExpression
            || expr instanceof ListExpression
        ) {
            return this.genericizeType(type)
        } else {
            return type;
        }
    }

    /** 
     * Returns the existing namespace definition at this path, or
     * will create every non-existent layer in the path if the full
     * path does not already exist.
     * 
     * TODO(namespaces): make sure theres no shenanigans that happen if u pass in an empty path
     * TODO(namespaces): handle conflicts when a namespace and other member types try to share the same name
     * */
    getOrCreateNamespace(path: string[]): NamespaceDefinition {
        let n: NamespaceDefinition = this.globalNamespace;
        for (const segment of path) {
            let candidate = n.getMemberOfType(segment, NamespaceDefinition);
            // create namespace if it doesn't exist yet but could
            if (!candidate) {
                // if a namespace is being newly created via a namespace statement, it is guaranteed to be
                // a user-created namespace and therefore is guaranteed to be referencable
                candidate = new NamespaceDefinition(segment).withFlags({isReferenceable: true});
                n.addMember(segment, candidate);
            }
            n = candidate;
        }
        return n;
    }

    public resolveIdentifier(identifier: Token): VariableEntry | Definition | null {
        let value: string = identifier.value;
        let frame: EnvironmentFrame | null = this.getNodeFrame(identifier);

        // TODO(namespaces): lump this in with the main tree walking logic?
        // right now a variable declared higher up in the tree
        // will shadow namespace members declared lower down
        let varEntry = frame.getVariableEntry(value, identifier.startPos);
        if (varEntry != undefined) return varEntry;


        let lastNamespace: NamespaceDefinition | null = null;
        while (frame != null) {
            if (frame.imports && frame.imports.has(value)) {
                return frame.imports.get(value)!;
            }
            if (frame.namespace) {
                let member = frame.namespace.getMember(value);
                // global namespace members need to be imported before they can be used
                if (member && !(member instanceof NamespaceDefinition && frame.namespace.isGlobalNamespace() && !(lastNamespace && member.isAncestorOf(lastNamespace)))) 
                    return member;

                // if we skipped some namespaces since multiple segments were
                // traveresed in a single frame (e.g. with namespace dingus.dongus {...}),
                // take into account the namespaces that were skipped
                if (lastNamespace) {
                    let namespaceToCheck: NamespaceDefinition | null = lastNamespace.parent;
                    while (namespaceToCheck && namespaceToCheck != frame.namespace) {
                        let member = namespaceToCheck.getMember(value);
                        if (member) return member;
                        namespaceToCheck = namespaceToCheck.parent;
                    }
                }

                lastNamespace = frame.namespace;
            }
            frame = frame.parent;
        }

        // global funcs/processes
        if (this.globalFunctions[identifier.value]?.length > 0)
            return this.globalFunctions[identifier.value][0];
        if (this.globalProcesses[identifier.value]?.length > 0)
            return this.globalProcesses[identifier.value][0];

        
        return null;
    }

    getRequirements(expression: ASTNode, frame: EnvironmentFrame): Requirement[] {
        if (expression instanceof Expression) expression = expression.getRealExpression();
        if (expression instanceof TypecastExpression) {
            // if an expression is being recast by the AS operator,
            // nothing inside it is needed to evaluated higher up types
            return []
        }
        else if (expression instanceof BinaryExpression) {
            let leftConstType = this.evaluateExpression(expression.left, EnvironmentFrame.DUMMY);
            let rightConstType = this.evaluateExpression(expression.right, EnvironmentFrame.DUMMY);

            // if the type of this operation can be evaluated without any context 
            // (e.g. (s"styled text" + dingus) will always be type txt no matter what 'dingus' is)
            // then none of the variables inside of it matter so they can be ignored
            if (Operations.evaluateBinaryType(leftConstType, expression.operator.type, rightConstType) != Type.unknown) {
                return [];
            } else {
                return [...this.getRequirements(expression.left, frame), ...this.getRequirements(expression.right, frame)];
            }
        }
        else if (expression instanceof VariableExpression) {
            return [{item: VariableId.fromExpression(expression), atPos: expression.startPos}];
        }
        else if (expression instanceof AccessExpression) {
            return this.getRequirements(expression.accessee, frame);
        }
        else if (expression instanceof CallExpression) {
            // the return type of a function doesn't depend on its args so the args don't need to be known
            // some shenanigans are gonna need to be done for functions that depend on tags but
            // i wont worry about that rn
            return []
        }
        else if (expression instanceof AtomicExpression) {
            if (expression.token.type == TokenType.IDENTIFIER && expression.token.value in this.globalNamespace.namespaces) {
                // dont count namespace identifiers as variable requirements
                return []
            } else {
                return this.getRequirements(expression.token, frame);
            }
        }
        else if (expression instanceof DictionaryEntryExpression) {
            return this.getRequirements(expression.value, frame);
        }
        else if (expression instanceof Token && expression.type == TokenType.IDENTIFIER) {
            return [{item: expression.value, atPos: expression.startPos}];
        }
        else {
            let requirements: Requirement[] = [];
            for (const child of expression.children) {
                requirements.push(...this.getRequirements(child, frame))
            }
            return requirements;
        }
    }
    
    // TODO: get inferences from ORs, find overlap, and apply the overlap
    // TODO: apply inferences after the if block if it always returns
    // TODO: apply inverse of inferences in else blocks
    // TODO: apply inference within the condition itself
    applyConditionInferenceVariables(opr: BooleanOperation | Expression, frame: EnvironmentFrame) {
        const getVarIdOfExpr = (expr?: Expression): VariableId | null => {
            if (!expr) return null;
            if (expr instanceof AtomicExpression && expr.token.type == TokenType.IDENTIFIER) {
                let resolved = this.resolveIdentifier(expr.token);
                if (isVariableEntry(resolved)) return resolved.id;
            } else if (expr instanceof VariableExpression) {
                return expr.getVarId();
            }
            return null;
        }

        // console.log(opr.constructor.name);
        if (opr instanceof BooleanOperation && opr.operation == TokenType.BOOL_AND) {
            this.applyConditionInferenceVariables(opr.a, frame);
            this.applyConditionInferenceVariables(opr.b!, frame);
        }
        // == comparison
        else if (
            (opr instanceof BinaryExpression && opr.operator.type == TokenType.DOUBLE_EQUALS)
            || (opr instanceof BooleanOperation && opr.operation == TokenType.BANG && opr.a instanceof BinaryExpression && opr.a.operator.type == TokenType.BANG_EQUALS)
        ) {
            let binary = opr instanceof BinaryExpression ? opr : opr.a as BinaryExpression;

            let varId = getVarIdOfExpr(binary.left);
            if (!varId) return;

            frame.registerVariable({
                id: varId,
                effectiveBeyondPosition: binary.endPos,
                requirements: this.getRequirements(binary.right, frame),
                valueExpression: binary.right
            });
        }
        else if (opr instanceof CallExpression) {
            // it's okay that expressions are being evaluated before types have been analyzed since var
            // namespace methods have no requirements to call so it will always return the right definition
            let calleeType = this.evaluateExpression(opr.callee);
            if (!calleeType.matches(Type.function)) return;
            let def = (calleeType.data as FuncTypeData).definition;

            // var.isType();
            if (def.action == actions.get(DFCodeblockName.IF_VARIABLE)!["VarIsType"]) {
                let [_, tags] = getTagsAndArgTypes(opr.args.elements, this);
                if (!tags.type) return;
                
                let varId = getVarIdOfExpr(opr.args.elements[0]);
                if (!varId) return;

                let type = (
                    tags.type == "Number" ? Type.num :
                    tags.type == "String" ? Type.str :
                    tags.type == "Styled Text" ? Type.txt :
                    tags.type == "Location" ? Type.loc :
                    tags.type == "Item" ? Type.item :
                    tags.type == "List" ? Type.list(Type.any) :
                    tags.type == "Potion effect" ? Type.pot :
                    tags.type == "Particle" ? Type.par : 
                    tags.type == "Vector" ? Type.vec :
                    tags.type == "Dictionary" ? Type.dict(Type.any)
                    : null
                )
                if (type == null) return;

                frame.registerVariable({
                    id: varId,
                    effectiveBeyondPosition: opr.endPos,
                    requirements: [],
                    type
                });
            }
        }
        // TODO: handle var.equals() block
    }

    applyStatementVariables(statement: Statement, frame: EnvironmentFrame) { 
        // function/process parameters
        if (statement instanceof FunctionStatement) {
            let namespace = frame.getRelevantNamespace();

            let def = this.functionStatementToDefinition(statement, frame);
            
            // if not inside a namespace, add directly to the typeprocessor
            // so that global functions & processes can have duplicate names
            if (namespace.isGlobalNamespace()) {
                let key = def.flags.isProcess ? "globalProcesses" : "globalFunctions";
                if (!this[key][statement.name.value]) this[key][statement.name.value] = [];
                this[key][statement.name.value].push(def);
            } else {
                frame.getRelevantNamespace().addMember(statement.name.value,def);
            }
        }
        // repeat counter var
        else if (statement instanceof RepeatStatement && statement.countExpression && statement.chunk) {
            let countExpression = statement.countExpression.getRealExpression();
            if (
                countExpression instanceof BinaryExpression 
                && countExpression.operator.type == TokenType.TO
            ) {
                let varExpr = countExpression.left;
                if (varExpr instanceof VariableExpression) {
                    frame.registerVariable({
                        id: varExpr.getVarId(), 
                        type: Type.num, 
                        effectiveBeyondPosition: statement.chunk.startPos,
                        astNode: countExpression,
                    });
                }
            }
        }
        // for loop vars
        else if (statement instanceof ForStatement && statement.iteratorExpression && statement.chunk) {
            let varTypes: Type[] = [];
            let requirements: Requirement[];

            let varExprs = statement.variableList.elements;
            let iteratorExpr = statement.iteratorExpression?.getRealExpression();
            if (isForLoopActionCall(iteratorExpr)) {
                varTypes.push(REPEAT_ACTIONS[iteratorExpr.callee.token.value].returnType);
                requirements = [];
            }
            else {
                requirements = this.getRequirements(statement.iteratorExpression, frame);
            }

            for (let i = 0; i < varExprs.length; i++) {
                let varExpr = varExprs[i];
                let varId: VariableId | undefined;
                if (varExpr instanceof VariableExpression) {
                    varId = varExpr.getVarId();
                } else if (varExpr instanceof AtomicExpression && varExpr.token.type == TokenType.IDENTIFIER) {
                    let varEntry = frame.getVariableEntry(varExpr.token.value, varExpr.startPos);
                    if (varEntry) varId = varEntry.id;
                }
                if (!varId) continue;

                frame.registerVariable({
                    id: varId, 
                    type: varTypes[i] ?? null, 
                    effectiveBeyondPosition: statement.chunk.startPos, 
                    requirements, 
                    valueExpression: statement.iteratorExpression, 
                    forLoopVarPos: i,
                    astNode: varExpr,
                });
            }
        }
        // if statement type inference
        else if (statement instanceof IfStatement || statement instanceof WhileStatement) {
            let booleanOpr = BooleanOperation.generateIfPossible(statement.condition.getRealExpression());
            if (booleanOpr instanceof BooleanOperation) booleanOpr = BooleanOperation.simplify(booleanOpr);
            this.applyConditionInferenceVariables(booleanOpr, frame)
        }
    }

    /** 
     * If a RootNode is passed in, an extra frame will be created to represent that RootNode's document 
     * The RootNode's statements will then be collected
     * */
    collectionStage(statements: RootNode[] | Statement[], defaultFrame: EnvironmentFrame = this.globalFrame) {        
        for (let statement of statements) {
            let frame = defaultFrame;
            // handle root nodes
            if (statement instanceof RootNode) {
                let rootFrame = frame.addChild(statement);
                this.framesByASTNode.set(statement, rootFrame);
                this.collectionStage(statement.statements, rootFrame);
                continue;
            }

            // handle declaration statements
            let varPositionOverride: number | undefined = undefined;
            if (statement instanceof DeclareStatement) {
                statement = statement.subStatement;
                // declare statements always push things to the top of the global frame
                frame = this.globalFrame; 
                varPositionOverride = -1;
            }
            
            // variable assignments
            if (statement instanceof AssignmentStatement
                && statement.isErrorFree()
            ) {
                for (let i = 0; i < statement.leftValues.length; i++) {
                    let variableExpr = statement.leftValues[i];
                    if (!(variableExpr instanceof VariableExpression)) continue;

                    // if this variable has already been declared and there's no explicit type
                    // being specified, don't override the var's type with the inferred value type
                    // also, "allow" having multiple declarations in the global frame since the compiler can 
                    // detect that and display a proper error
                    if (!variableExpr.assignedType && frame != this.globalFrame) {
                        let existingEntry = frame.getVariableEntry(variableExpr.getVarId(), variableExpr.startPos);
                        if (existingEntry) continue;
                    }

                    let varId = VariableId.fromExpression(variableExpr);
                    let description = commentsToDocumentation(statement.attachedComments);
                    if (variableExpr.assignedType) {
                        frame.registerVariable({
                            id: varId, 
                            type: 
                            this.evaluateExplicitType(variableExpr.assignedType.type, {reportErrors: true}), 
                            effectiveBeyondPosition: varPositionOverride ?? statement.endPos,
                            astNode: statement,
                            description,
                        });
                    } else {
                        let value = statement.rightValue;
                        frame.registerVariable({
                            id: varId, 
                            type: null, 
                            effectiveBeyondPosition: varPositionOverride ?? statement.endPos, 
                            requirements: this.getRequirements(value, frame), 
                            valueExpression: value, 
                            assignmentVarPos: i,
                            astNode: statement,
                            description,
                        });
                    }
                }
            }
            else if (statement instanceof ExpressionStatement
                && statement.expression instanceof VariableExpression
            ) {
                let variableExpr = statement.expression;
                let varId = VariableId.fromExpression(variableExpr);
                let existingDeclaration = frame.getVariableEntry(varId, variableExpr.startPos);

                // "allow" having multiple declarations in the global frame since the compiler can 
                // detect that and display a proper error
                if (existingDeclaration && !variableExpr.assignedType && frame != this.globalFrame) continue;

                frame.registerVariable({
                    id: varId,
                    type: variableExpr.assignedType ? this.evaluateExplicitType(variableExpr.assignedType.type, {reportErrors: true}) : null,
                    effectiveBeyondPosition: varPositionOverride ?? statement.endPos,
                    astNode: variableExpr,
                    description: commentsToDocumentation(statement.attachedComments)
                });
            }
            // namespace variable declarations
            else if (statement instanceof NamespaceVariableStatement) {
                let relevantNamespace = defaultFrame.getRelevantNamespace();
                if (relevantNamespace.isGlobalNamespace()) {
                    this.reportError(statement.keyword,"Declarations using the 'var' keyword can only be placed in namespaces.");
                    continue;
                }
                
                let type = statement.type ? this.evaluateExplicitType(statement.type.type) : Type.any;

                relevantNamespace.addMember(statement.identifier.value,
                    new NamespaceVariableDefinition(
                        statement.identifier.value,
                        type,
                        commentsToDocumentation(statement.attachedComments)
                    ).withASTNode(statement)
                )
            }
            // schema statements 
            else if (statement instanceof SchemaStatement) {
                let relevantNamespace = defaultFrame.getRelevantNamespace();
                if (relevantNamespace.isGlobalNamespace()) {
                    this.reportError(statement,"Schemas can only be applied to namespaces");
                    continue;
                }

                relevantNamespace.schemaStatements.push(statement);
                if (relevantNamespace.schema) continue;

                relevantNamespace.schema = this.evaluateExplicitType(statement.type,{allowNamespaceMemberValues: true,reportErrors: true});
            }
            // import statements
            else if (statement instanceof ImportStatement) {
                defaultFrame.importStatements.push(statement)
                continue;
            }
            //=- stuff below here is for entering child frames -=\\
            else {
                childLoop: for (let c of statement.children) { 
                    // fix else ifs not getting their own frames
                    if (c instanceof IfStatement && c.chunk) {
                        this.collectionStage([c], frame)
                    }

                    if (c instanceof ChunkExpression) {
                        let subFrame: EnvironmentFrame;
                        // consider contents of perselected statements to be on the same level as the statement's parent
                        if (statement instanceof PerSelectedStatement) { 
                            subFrame = frame;
                        } else {
                            subFrame = frame.addChild(c);
                            this.framesByASTNode.set(c, subFrame);
                        }

                        // handle namespace statements
                        if (statement instanceof NamespaceStatement && statement.path instanceof NamespacePathExpression) {
                            let path = defaultFrame.getRelevantNamespace().getPath();
                            for (const segment of statement.path.segments()) {
                                path.push(segment.value);
                                // make sure you can't add members to closed namespaces
                                let ns = this.getOrCreateNamespace(path);
                                if (ns.flags.isClosed) {
                                    this.reportError(segment,"Members cannot be added to this namespace");
                                    continue childLoop;
                                }
                            }
                            subFrame.namespace = this.getOrCreateNamespace(path).withASTNode(statement);
                        }
                        // these functions need to be called in this order since
                        // `c.statements`'s variables could be influenced by the result of
                        // applyStatementVariables (e.g. when `statement` is a function with params)
                        this.applyStatementVariables(statement, subFrame);
                        this.collectionStage(c.statements, subFrame);
                    }
                }
            }
        }
    }

    evaluateImports(frame) {
        for (const statement of frame.importStatements) {
            let namespaceBeingAccessed = this.globalNamespace;
            let member: Definition | undefined;
            if (!(statement.path instanceof NamespacePathExpression)) {
                this.reportError(statement,"Expected namespace path following import keyword");
                continue;
            }
            let path = [...statement.path.segments()]
            if (path.length == 0) continue;
            for (let i = 0; i < path.length; i++) {
                let segment = path[i];
                member = namespaceBeingAccessed.getMember(segment.value);
                if (!member) {
                    this.reportError(segment,
                        namespaceBeingAccessed.isGlobalNamespace() ? `Namespace '${segment.value}' does not exist`
                        : `Member '${segment.value}' does not exist in namespace '${namespaceBeingAccessed.getStringifiedPath()}'`
                    )
                    break;
                };

                if (member instanceof NamespaceDefinition) {
                    namespaceBeingAccessed = member;
                }
                // if this is not a namespace but theres more in the path after it, error
                else if (i != path.length-1) {
                    this.reportError(path[i+1],`'${namespaceBeingAccessed.getStringifiedPath()}.${segment.value}' is not a namespace, so its members cannot be imported.`)
                    member = undefined;
                    break;
                }
            }
            if (member) {
                // TODO(namespaces): rework this to fold it into the main variable thingy
                let ident = statement.asIdentifier?.value ?? path[path.length-1].value;
                if (frame.imports.has(ident)) {
                    this.reportError(statement,`Something has already been imported under the name '${ident}'`);
                } else {
                    frame.imports.set(ident,member);
                }
            }
        }

        for (const [astNode, child] of frame.children.entries()) {
            this.evaluateImports(child);
        }
    }


    // cache containing namespaces which have been verified
    // as being able to be (or not being able to be) auto-inserted. 
    private autoInsertableNamespaces: Map<Definition, boolean> = new Map();

    /**
     * Auto-inserts missing members that have default values in a schema
     * and infers types for vars that have a default value but no explicit type
     */
    applyNamespaceDefaults(namespace: NamespaceDefinition) {
        if (namespace == this.globalNamespace) this.autoInsertableNamespaces.clear();
        let schema = namespace.getSchemaType();
        
        const isDefAutoInsertable = (def: Definition): boolean => {
            let isAutoInsertable = false;
            if (def.isNamespaceVariableDefinition() && def.astNode?.defaultValue) {
                isAutoInsertable = true;
            } else if (def.isNamespaceDefinition()) {
                if (this.autoInsertableNamespaces.has(def)) {
                    return this.autoInsertableNamespaces.get(def)!;
                }
                isAutoInsertable = true;
                // only auto insert a namespace of all of its descendants are auto-insertable
                // cuz if there are missing required descendants u want the error to be reported
                // at the highest up missing namespace
                for (const [key, member] of def.iterateMembers()) {
                    if (!isDefAutoInsertable(member)) {
                        isAutoInsertable = false;
                        break;
                    }
                }
                this.autoInsertableNamespaces.set(def, isAutoInsertable)
            }

            return isAutoInsertable;
        }

        // add in all missing members and apply schemas inherited from ancestors
        if (schema?.matches(Type.namespace)) {
            let def = (schema.data as NamespaceTypeData).namespace;
            // before this namespace can be processed, the schema that applies to it needs to be processed first
            this.applyNamespaceDefaults(def);

            // inherit schema tarteting this namespace's members if none is defined but one is expected
            if (!namespace.schema && namespace.schemaStatements.length == 0 && def.schema)
                namespace.schema = def.schema;

            for (const [key, member] of def.iterateMembers()) {
                // schema validation & inheritence
                if (namespace.hasMember(key)) {
                    if (!member.isNamespaceDefinition()) continue;
                    let existingMember = namespace.getMember(key);
                    if (!existingMember?.isNamespaceDefinition()) continue;
                    let expectedSchema = member.schema;
                    if (!expectedSchema) continue;
                    // error for incompatible schema
                    else if (existingMember.schema) {
                        if (!existingMember.schema.isAssignableTo(expectedSchema)) {
                            for (const astNode of existingMember.schemaStatements) {
                                this.reportError(astNode, `Type '${existingMember.schema}' is not assignable to type '${expectedSchema}'`);
                            }
                        }
                    } 
                    // inherit the correct schema if none is defined
                    else {
                        existingMember.schema = expectedSchema;
                    }
                } 
                // auto insertion if the member doesnt exist
                else { 
                    if (!isDefAutoInsertable(member)) continue;
                    let newMember = member.clone();
                    if (newMember.isFunctionDefinition() || newMember.isNamespaceDefinition()) 
                        newMember.flags.isVirtual = false;
                    namespace.addMember(key, newMember);
                }
            }
        }

        // type inference & recurse
        for (const [key, m] of namespace.iterateMembers()) {            
            if (m.isNamespaceVariableDefinition()) {
                let astNode = m.astNode;
                if (!astNode) continue;
                if (!astNode.type && astNode.defaultValue) {
                    let exprType = this.evaluateExpression(astNode.defaultValue);
                    let expectedType = namespace.getSchemaTypeOfMember(key);
                    if (expectedType && !expectedType.matches(Type.any)) {
                        if (exprType.isAssignableTo(expectedType)) {
                            // if a schema is defined and the expr type is compatible, just use the schema type
                            m.type = expectedType;
                        } else {
                            // if a schema is defined and the expr type is incompatible, use exact expr
                            m.type = exprType
                        }
                    } 
                    // otherwise do normal var definition genericization
                    else {
                        m.type = this.genericizeBasedOnExpression(exprType, astNode.defaultValue);
                    }
                }
            } else if (m.isNamespaceDefinition()) {
                this.applyNamespaceDefaults(m);
            }
        }
    }

    // TODO(namespaces): clean this up a lil
    evaluationStage(frame: EnvironmentFrame = this.globalFrame) {
        this.expressionTypeCache.clear();

        if (frame == this.globalFrame) {
            // auto-import builtin namespaces
            // TODO: change how this is done?
            for (const ident of Object.keys(BUILTIN_NAMESPACE_DEFAULT_STATES)) {
                let member = this.globalNamespace.getMember(ident);
                if (!member) throw new Error(`Attempted to auto import non-existant namespace '${ident}'`);
                frame.imports.set(ident,member);
            }

            
            // resolve all imports before touching variables
            this.evaluateImports(frame);

            // since namespace vars default values cant reference any other variables,
            // its fine to generate their types from the expressions before the wider type environment has been solved
            this.applyNamespaceDefaults(this.globalNamespace);   
        }

        // solve variables
        let newSolves = -1;
        let hitWall = false;
        // keep going until no more progress is being made, then solve everything in one final pass using available information
        // this allows dicts/lists with unknown fields to sub in 'any' for those fields and still type everything else
        while (!hitWall) {
            if (newSolves == 0) {
                hitWall = true;
            }
            newSolves = 0;


            for (const [id, allEntries] of frame.entryLists()) {
                for (const entry of allEntries) {
                    if (entry.solved) continue;
    
                    // check if all requirements have been solved
                    // unless we're in the final pass
                    if (!hitWall) {
                        let allRequirementsSolved = true;
                        for (const requirement of entry.requirements) {
                            let rEntry = frame.getVariableEntry(requirement.item, requirement.atPos);
                            // TODO: probably the null case should be handled in a special way
                            if (rEntry == null || rEntry.solved == false) {
                                allRequirementsSolved = false;
                                break;
                            }
                        }
                        if (!allRequirementsSolved) continue;
                    }


                    if (!entry.valueExpression) continue;
    
                    let exprType = this.evaluateExpression(entry.valueExpression, frame);
                    if (entry.forLoopVarPos != undefined) {
                        if (exprType.matches(Type.list) && entry.forLoopVarPos == 0) {
                            entry.type = exprType.getMemberType();
                        } else if (exprType.matches(Type.dict) || exprType.matches(Type.namespace)) {
                            entry.type = (
                                entry.forLoopVarPos == 0 ? Type.str
                                : exprType.getMemberType()
                            );
                        } else {
                            entry.type = Type.unknown;
                        }
                    } else if (entry.assignmentVarPos != undefined) {
                        if (exprType.matches(Type.multivalue)) {
                            let multiValueData = (exprType.data as MultiValueTypeData);
                            if (entry.assignmentVarPos < multiValueData.types.length) {
                                entry.type = multiValueData.types[entry.assignmentVarPos];
                            } else {
                                entry.type = multiValueData.overflowType;
                            }
                        }
                        else if (entry.assignmentVarPos == 0) {
                            entry.type = this.genericizeBasedOnExpression(exprType, entry.valueExpression);
                        } else {
                            entry.type = Type.unknown;
                        }
                    } else {
                        entry.type = exprType;
                    }

                    entry.solved = true;
                    newSolves++;
                }
            }
        }

        // once this frame's been solved as far as it can go, process child frames
        for (const [astNode, child] of frame.children.entries()) {
            this.evaluationStage(child);
        }

        // validate namespaces against schemas
        if (frame == this.globalFrame) {
            this.validateNamespaces(this.globalNamespace);
        }
    }

    /**
     * Validates namespace members against schemas and
     * reports errors for duplicate members
     */
    private validateNamespaces(namespace: NamespaceDefinition) {
        if (namespace.schemaStatements.length > 1) {
            for (const s of namespace.schemaStatements) {
                this.reportError(s,"Schema declared in multiple places");
            }
        } else if (namespace.schemaStatements.length == 1 && namespace.schema && namespace.schema.matches(Type.namespace)) {
            let schema = (namespace.schema.data as NamespaceTypeData).namespace;
            this.validateNamespaces(schema);
        }

        // throw error if a schema type has been defined on this namespace by one of its ancestors
        // but the locally defined schema doesn't match
        let appliedSchema = namespace.getSchemaType();
        if (appliedSchema?.matches(Type.namespace)) {
            let expectedSchema = (namespace.getSchemaType()?.data as NamespaceTypeData)?.namespace?.schema;
            if (namespace.parent && namespace.schemaStatements.length > 0) {
                if (namespace.schema && expectedSchema && !namespace.schema.isAssignableTo(expectedSchema)) {
                    for (const s of namespace.schemaStatements) {
                        this.reportError(s,`Expected schema of type '${expectedSchema}', got '${namespace.schema}'`);
                    }
                }
                else if (namespace.schema && !expectedSchema) {
                    for (const s of namespace.schemaStatements) {
                        this.reportError(s,`Expected this namespace to have no schema, got a schema of type '${namespace.schema}'`);
                    }
                }
            }
        }

        for (const [key, members] of Object.entries(namespace.members)) {
            if (members.length > 1) {
                for (const m of members) {
                    if (!(m.isUserDefinable() && m.astNode instanceof ASTNode)) continue;
                    this.reportError(m.astNode,`Member '${key}' declared in multiple places`);
                }
                continue;
            }
            let m = members[0];

            let type = getNamespaceMemberType(namespace,key);
            let expectedType = namespace.getSchemaTypeOfMember(key);

            let errorNodes: ASTNode[] = [];
            if (m.isNamespaceDefinition()) {
                // errors should be reported on all namespace nodes that are descendants of this
                function addDescendants(m: Definition, levelsTraversed: number) {
                    if (!m.isNamespaceDefinition()) return;
                    for (const node of m.astNode) {
                        if (node instanceof NamespaceStatement && node.path instanceof NamespacePathExpression) {
                            // throw error on the relevant part of the path instead of the whole statement
                            let segments = [...node.path.segments()];
                            let segmentIndex = segments.length-1-levelsTraversed;
                            // if segmentIndex < 0, that means the relevant part of the path isn't in this node
                            // and has been handled by a node that corresponds to a higher up namespace
                            if (segmentIndex >= 0) 
                                errorNodes.push(segments[segmentIndex]);
                        } else if (node instanceof NamespaceTypeExpression) {
                            errorNodes.push(node.keyword);
                        } else {
                            errorNodes.push(node);
                        }
                    }
                    for (const childMembers of Object.values(m.members)) {
                        for (const c of childMembers) {
                            addDescendants(c,levelsTraversed+1);
                        }
                    }
                }
                addDescendants(m,0);
            } else if (m.isUserDefinable() && m.astNode instanceof ASTNode) {
                errorNodes.push(m.astNode);
            }

            let missingMemberError: string | undefined;
            if (m.isNamespaceDefinition() && expectedType?.matches(Type.namespace))  {
                let missingMemberKeys = (
                    new Set(Object.keys((expectedType.data as NamespaceTypeData).namespace.members))
                    .difference(new Set(Object.keys(m.members)))
                );
                if (missingMemberKeys.size > 0) {
                    missingMemberError = (
                        "The following members are missing from this namespace but are required by its schema:\n"+
                        [...missingMemberKeys.values().map(k => `- '${k}': ${expectedType.getMemberType(k)}`)].sort().join("\n")
                    );
                }
            }

            let shouldContinue = true;
            for (const errorNode of errorNodes) {
                if (expectedType && !type.isAssignableTo(expectedType)) {
                    if (expectedType.matches(Type.namespace) && !type.matches(Type.namespace)) {
                        this.reportError(errorNode, `This namespace can only contain sub-namespaces`);
                    } else if (expectedType.matches(Type.void)) {
                        this.reportError(errorNode, `Member named '${key}' is not allowed in this namespace`);
                    } else if (type.matches(Type.namespace)) {
                        if (!expectedType.matches(Type.namespace))
                            this.reportError(errorNode, `Sub-namespaces are not allowed here`);
                    } else {
                        this.reportError(getImprovedErrorNode(errorNode), `Expected type '${expectedType}' for member '${key}', got '${type}'`);
                    }
                    // shouldContinue = false;
                }
                if (missingMemberError) this.reportError(errorNode, missingMemberError);
            }

            if (shouldContinue && m.isNamespaceDefinition()) {
                this.validateNamespaces(m);
            }
        }
    }

    private evaluateExpressionLogic(expression: Expression, frame: EnvironmentFrame): Type {
        expression = expression.getRealExpression();
        if (expression instanceof AtomicExpression) {
            let token = expression.token;
            switch (token.type) {
                case TokenType.IDENTIFIER: {
                    let resolved = this.resolveIdentifier(token);
                    if (resolved instanceof NamespaceDefinition) {
                        return Type.namespace(resolved);
                    }
                    else if (resolved instanceof FunctionDefinition) {
                        return Type.function(resolved);
                    }
                    else if (resolved instanceof NamespaceVariableDefinition) {
                        return resolved.type;
                    }
                    else if (isVariableEntry(resolved) && resolved.type != null) {
                        return resolved.type;
                    }
                    return Type.unknown;
                };
                case TokenType.NUMERIC_LITERAL: return Type.num;
                case TokenType.NUMEXPR_LITERAL: return Type.num;
                case TokenType.STRING_LITERAL: return Type.str;
                case TokenType.STYLED_LITERAL: return Type.txt;
                default: return Type.unknown;
            }
        }
        else if (expression instanceof ListExpression) {
            let indexTypes = expression.elements.map(elm => this.evaluateExpression(elm, frame));
            return Type.list(Type.void, indexTypes);
        }
        else if (expression instanceof DictionaryExpression) {
            let keyTypes: {[key: string]: Type} = {};
            let keyDescriptions: {[key: string]: string} = {};
            for (const entry of expression.entries) {
                if (!(entry.key instanceof Token)) continue;
                keyTypes[entry.key.value] = this.evaluateExpression(entry.value);
                let documentation = commentsToDocumentation(entry.attachedComments)
                if (documentation != undefined) keyDescriptions[entry.key.value] = documentation;
            }
            return Type.dict(Type.void, keyTypes, keyDescriptions);
        }
        else if (expression instanceof VariableExpression) {
            return frame.getVariableType(VariableId.fromExpression(expression), expression.startPos);
        }
        else if (expression instanceof TypecastExpression) {
            return this.evaluateExplicitType(expression.type);
        }
        else if (expression instanceof AccessExpression) {
            return this.evaluateExpression(expression.accessee, frame).getPropertyType(expression.propertyName.value, this);
        }
        else if (expression instanceof BracketedAccessExpression) {
            let propNameExpr = expression.propertyName.getRealExpression();
            let propName: number | string | undefined = undefined;
            if (propNameExpr instanceof AtomicExpression) {
                if (propNameExpr.token.type == TokenType.NUMERIC_LITERAL) {
                    let parsed = tcParseNumber(propNameExpr.token.value);
                    if (!isNaN(parsed)) {
                        propName = parsed;
                    }
                }
                else {
                    propName = propNameExpr.token.value;
                }
            }
            return this.evaluateExpression(expression.accessee, frame).getMemberType(propName);
        }
        else if (expression instanceof CallExpression) {
            let calleeType = this.evaluateExpression(expression.callee);
            let def: FunctionDefinition | null;
            if (calleeType.matches(Type.function)) {
                def = (calleeType.data as FuncTypeData).definition;
            }
            else if (calleeType.matches(Type.namespace)) {
                def = (calleeType.data as NamespaceTypeData).namespace.nameFunction!;
            } else {
                return Type.unknown;
            }
            let methodCallOf: Type | undefined;
            if (expression.callee instanceof AccessExpression) {
                methodCallOf = this.evaluateExpression(expression.callee.accessee);
            }
            return def.getReturnType(expression.args.elements, this, methodCallOf) ?? Type.unknown;
        }
        else if (expression instanceof BinaryExpression) {
            return Operations.evaluateBinaryType(
                this.evaluateExpression(expression.left, frame),
                expression.operator.type,
                this.evaluateExpression(expression.right, frame),
            )
        }
        else if (expression instanceof UnaryPrefixExpression) {
            return Operations.evaluateUnaryType(
                expression.operator.type,
                this.evaluateExpression(expression.right, frame),
            )
        } 
        else if (expression instanceof SelectionExpression) {
            let definitionBank = expression.keyword.type == TokenType.SELECT ? SELECT_ACTIONS : FILTER_ACTIONS
            if (expression.name.value in definitionBank) {
                return Type.function(definitionBank[expression.name.value])
            } else {
                return Type.unknown;
            }
        } else {
            return Type.unknown;
        }
    }

    evaluateExpression(expression: Expression, frame: EnvironmentFrame = this.getNodeFrame(expression)): Type {
        let cachedType = this.expressionTypeCache.get(expression)?.get(frame);
        if (cachedType) return cachedType;
        let type = this.evaluateExpressionLogic(expression, frame);
        this.expressionTypeCache.getOrInsert(expression,new Map()).set(frame, type);
        return type;
    }

    functionStatementToDefinition(statement: FunctionStatement, frame?: EnvironmentFrame): FunctionDefinition {
        let signatureParams: ParameterSignatureEntry[] = [];

        if (statement.params) {
            let seenNames: Set<string> = new Set();
            for (const param of statement.params.elements) {
                if (seenNames.has(param.name.value)) continue;
                seenNames.add(param.name.value);

                let type: Type;
                let varType: Type;
                if (param.assignedType) {
                    type = this.evaluateExplicitType(param.assignedType.type, {reportErrors: true, allowVarType: true});
                    if (param.ellipses) {
                        varType = Type.list(type);
                    } else if (type.matches(Type.var)) {
                        varType = (type.data as VarTypeData).varType;
                    } else {
                        varType = type;
                    }
                } else {
                    type = Type.any;
                    varType = Type.any;
                }
                let description = commentsToDocumentation(param.attachedComments);
                if (frame) frame.registerVariable({
                    id: VariableId.get(VariableScope.LINE,param.name.value),
                    type: varType,
                    effectiveBeyondPosition: statement.chunk.startPos,
                    astNode: param,
                    description,
                })
                signatureParams.push({
                    name: param.name.value, 
                    type: type,
                    optional: param.optionalMarker != null || (param.ellipses == null && param.defaultValue != null), 
                    plural: param.ellipses != null,
                    description,
                })
            }
        }

        let returnType: Type = Type.void;
        if (statement.returnType != null) {
            if (statement.returnType.types.length == 1) {
                returnType = this.evaluateExplicitType(statement.returnType.types[0], {reportErrors: true});
            } else {
                returnType = Type.multivalue(statement.returnType.types.map(t => this.evaluateExplicitType(t, {reportErrors: true})), Type.void);
            }
        }

        // frame here will be the function's chunk's frame so the parent needs to be accessed 
        let isProcess = statement.headerType == DFCodeblockName.PROCESS;
        
        return (new FunctionDefinition(statement.name.value)
            .withAction(isProcess ? actions.get(DFCodeblockName.START_PROCESS)?.dynamic : actions.get(DFCodeblockName.CALL_FUNCTION)?.dynamic)
            .withDescription(commentsToDocumentation(statement.attachedComments))
            .withSignatures([{params: signatureParams}])
            .withReturnType(returnType)
            .withCompilationBody(isProcess ? COMPILE_START_PROCESS : COMPILE_CALL_FUNCTION)
            .withASTNode(statement)
            .withFlags({isProcess,isReferenceable:true,isUserDefined: true})
        );
    }

    evaluateExplicitNamespaceType(def: NamespaceDefinition, statements: Statement[], reportErrors?: boolean, allowNamespaceMemberValues?: boolean) {
        for (const statement of statements) {
            if (statement instanceof NamespaceVariableStatement) {
                // error handling
                if (reportErrors) {
                    if (!statement.type) 
                        this.reportError(statement,`Namespace variable inside of a type declaration must be explicitly typed.\nTry adding \`: any\` after '${statement.identifier.value}' if this is supposed to be an \`any\` typed variable.`);
                    if (statement.operator && !allowNamespaceMemberValues)
                        this.reportError(statement.defaultValue ?? statement.operator,"Namespace variable inside of a type declaration cannot be assigned a default value");
                    if (def.getMember(statement.identifier.value))
                        this.reportError(statement.identifier,`Member '${statement.identifier.value}' has already been assigned a type`);
                }
                let type = statement.type ? this.evaluateExplicitType(statement.type.type,{reportErrors}) : Type.any;
    
                def.addMember(statement.identifier.value,
                    new NamespaceVariableDefinition(
                        statement.identifier.value,
                        type,
                        commentsToDocumentation(statement.attachedComments)
                    ).withASTNode(statement)
                )
            }
            else if (statement instanceof FunctionStatement) {
                if (reportErrors && !(statement.chunk instanceof MissingExpression)) {
                    this.reportError(statement.chunk, "Namespace function inside of a type declaration cannot be assigned a default implementation");
                }
                let m = this.functionStatementToDefinition(statement);
                m.flags.isVirtual = true;
                def.addMember(statement.name.value, m);
            }
            else if (statement instanceof NamespaceStatement) {
                let segments: Token[];
                if (statement.path instanceof MissingExpression || (segments = [...statement.path.segments()]).length == 0 ) {
                    if (reportErrors) this.reportError(statement.path, "Expected name (or path) for namespace member");
                    continue;
                }
                if (segments.length != 1) {
                    if (reportErrors) this.reportError(statement.path, "Namespace path may not traverse more than one level inside a type declaration")
                    continue;
                }
                if (statement.chunk instanceof MissingExpression) {
                    if (reportErrors) this.reportError(statement.path, "Expected namespace body following namespace name");
                    continue;
                }

                let identifier = segments[0].value;
                if (def.getMember(identifier))
                    this.reportError(segments[0],`Member '${identifier}' has already been assigned a type`);

                let m = new NamespaceDefinition(identifier)
                    .withFlags({isVirtual: true, isReferenceable: true})
                    .withASTNode(statement);
                this.evaluateExplicitNamespaceType(m, statement.chunk.statements, reportErrors, allowNamespaceMemberValues);
                def.addMember(identifier, m);
            }
            else if (statement instanceof SchemaStatement) {
                def.schema = this.evaluateExplicitType(statement.type,{reportErrors: true, allowNamespaceMemberValues: true});
                def.schemaStatements.push(statement);
            }
            else {
                if (reportErrors) this.reportError(statement, "This kind of statement is not allowed here.");
            }
        }
    }

    evaluateExplicitType(expression: TypeExpression, {allowEllipses, allowVarType, allowNamespaceMemberValues, reportErrors}: {allowEllipses?: boolean, allowVarType?: boolean, allowNamespaceMemberValues?: boolean, reportErrors?: boolean} = {}): Type {
        if (!allowEllipses && expression.ellipses){ 
            if (reportErrors) this.reportError(expression.ellipses, `Ellipses are not allowed here`);
        }

        // special syntax handling
        if (expression.type instanceof ListExpression) {
            let elementTypes: Type[] = [];
            let genericType: Type | undefined;

            let nonEllipsesTypeFound = false;
            // iterate in reverse so ellipses error handling can be done in the same loop as type evaluation
            for (let i = expression.type.elements.length-1; i >= 0; i--) {
                let element = expression.type.elements[i];
                if (element.ellipses) {
                    if (nonEllipsesTypeFound) {
                        if (reportErrors) this.reportError(
                            element,
                            `Overflow type must come at the end of the list, after all positional types`
                        );
                    }
                    if (genericType == undefined) {
                        genericType = this.evaluateExplicitType(element, {allowEllipses: true, reportErrors});
                    } else {
                        if (reportErrors) this.reportError(
                            element,
                            `Lists may only specify one overflow type`
                        );
                    }
                } else {
                    elementTypes.unshift(this.evaluateExplicitType(element, {reportErrors}))
                    nonEllipsesTypeFound = true;
                }
            }

            return Type.list(genericType ?? Type.void,elementTypes);
        }
        else if (expression.type instanceof DictionaryTypeExpression) {
            let elementTypes: {[key: string]: Type} = {};
            let elementDescriptions: {[key: string]: string} = {};
            let genericType: Type | undefined;

            // overflow type
            for (let i = expression.type.overflowTypes.length-1; i >= 0; i--) {
                let type = expression.type.overflowTypes[i];
                if (!type.ellipses) {
                    if (reportErrors) this.reportError(type, "Expected key name before this type or ellipses after this type");
                    continue;
                }

                if (genericType == undefined) {
                    genericType = this.evaluateExplicitType(type, {allowEllipses: true, reportErrors});
                } else {
                    if (reportErrors) this.reportError(type, "Dictionaries may only specify one overflow type");
                }
            }

            // key types
            for (let entry of expression.type.entries) {
               elementTypes[entry.key.value] = this.evaluateExplicitType(entry.value, {reportErrors});
               let documentation = commentsToDocumentation(entry.attachedComments)
               if (documentation != undefined) elementDescriptions[entry.key.value] = documentation;
            }


            return Type.dict(genericType ?? Type.void,elementTypes,elementDescriptions);
        }
        else if (expression.type instanceof FunctionTypeExpression) {
            let isProcess = expression.type.isProcess();
            let def = new FunctionDefinition(`<variable ${isProcess ? 'process' : 'function'}>`)
                .withFlags({isVirtual: true, isReferenceable: true, isProcess})
                .withCompilationBody(COMPILE_CALL_FUNCTION);

            // parameters
            let params: ParameterSignatureEntry[] = [];
            if (expression.type.parameters) {
                let i = 0;
                for (const p of expression.type.parameters.elements) {
                    let type = (
                        p.assignedType 
                        ? this.evaluateExplicitType(p.assignedType.type,{allowVarType: true, allowEllipses: false, reportErrors: true})
                        : Type.any
                    );
                    i++;
                    params.push({
                        name: p.name.value,
                        type: type,
                        optional: !!p.optionalMarker,
                        plural: !!p.ellipses,
                    });

                    // error for default value
                    if (p.defaultValue) {
                        this.reportError(p.defaultValue,"Parameters in function types cannot specify default values");
                    }
                }
            }
            def.withSignatures([{params: params}]);

            // return types
            let returnType: Type;
            let returnTypeExpr = expression.type.returnType;
            if (!returnTypeExpr) {
                returnType = Type.void;
            } else if (returnTypeExpr.elements.length == 0) {
                returnType = Type.void;
                this.reportError(returnTypeExpr,"Expected return type inside brackets of function type");
            } else if (returnTypeExpr.elements.length == 1) {
                returnType = this.evaluateExplicitType(returnTypeExpr.elements[0],{reportErrors: true});
            } else {
                returnType = Type.multivalue(
                    returnTypeExpr.elements.map(e => this.evaluateExplicitType(e, {reportErrors: true})),
                    Type.void
                );
            }

            if (!isProcess) {
                def.withReturnType(returnType);
            } else if (returnType != Type.void) {
                this.reportError(returnTypeExpr ?? expression, "Processes cannot have return types");
            }

            return Type.function(def);
        }
        else if (expression.type instanceof NamespaceTypeExpression) {
            let def = new NamespaceDefinition("<variable namespace>")
                .withFlags({isVirtual: true, isReferenceable: true})
                .withASTNode(expression.type);

            if (!(expression.type.chunk instanceof ChunkExpression)) {
                return Type.namespace(def);
            }

            this.evaluateExplicitNamespaceType(def, expression.type.chunk.statements, reportErrors, allowNamespaceMemberValues)

            return Type.namespace(def);
        }

        let name = expression.type.value;
        if (name == "var" && !allowVarType) {
            if (reportErrors) this.reportError(
                expression.type,
                `Variable type is not allowed here`
            );
        }
        if (Type[name] && Type[name] instanceof Type) {
            if (expression.subType) {
                if (reportErrors) this.reportError(
                    expression.subType,
                    `Type '${name}' is not generic and does not support subtypes`
                );
            }
            return Type[name];
        } else if (Type[name] && Type[name].constructsType) {
            let constructor = Type[name] as TypeConstructor<(...args: any[]) => Type>;
            if (constructor.subTypeCount == 0) {
                if (reportErrors) this.reportError(
                    expression,
                    `Type '${name}' cannot be directly assigned`
                )
                return Type.unknown;
            }
            let argTypes: Type[] = [];
            if (expression.subType != undefined) {
                argTypes = expression.subType.elements.map(elm => {
                    return this.evaluateExplicitType(elm, {reportErrors});
                })
                if (argTypes.length > constructor.subTypeCount) {
                    if (reportErrors) this.reportError(
                        expression.subType,
                        `Type '${name}' expects ${constructor.subTypeCount} argument${ps(constructor.subTypeCount)}, ${argTypes.length} were provided.`
                    );
                    // strip off extra types before passing into constructor
                    argTypes.length = constructor.subTypeCount;
                }
            }
            // fill in 'any' for non-specified types
            for (let i = argTypes.length; i < constructor.subTypeCount; i++) {
                argTypes.push(Type.any);
            }
            return constructor(...argTypes);
        } else {
            if (reportErrors) this.reportError(
                expression,
                `Invalid type '${name}'`
            );
            return Type.unknown;
        }
    }

    getNodeFrame(node: ASTNode): EnvironmentFrame {
        let frame = this.framesByASTNode.get(node);
        if (frame) {
            return frame;
        } else if (node.parent == null) {
            return this.globalFrame;
        } else {
            return this.getNodeFrame(node.parent);
        }
    }

    /** Will generate it if it does not exist */
    private getFallbackCallOrStartDef(isProcess: boolean, name: string): FunctionDefinition {
        let def = this.fallbackCallOrStartDefs.get(isProcess)?.get(name);
        if (def) {
            return def;
        } else {
            def = (new FunctionDefinition(name)
                .withAction(isProcess ? actions.get(DFCodeblockName.START_PROCESS)?.dynamic : actions.get(DFCodeblockName.CALL_FUNCTION)?.dynamic)
                // TODO: allow declaring functions/parameter signatures with wildcards and hook into those declarations to find signatures
                .withSignatures([{params: [
                    {name: "arguments", type: Type.any, optional: true, plural: true}
                ]}])
                .withReturnType(Type.void)
                .withCompilationBody(isProcess ? COMPILE_START_PROCESS : COMPILE_CALL_FUNCTION,)
            );
            this.fallbackCallOrStartDefs.get(isProcess)?.set(name, def);
            return def;
        }
    }

    getUserFuncDef(isProcess: boolean, name: string, allowFallback: boolean): FunctionDefinition | undefined {
        let normalDef = this[isProcess ? "globalProcesses" : "globalFunctions"][name]?.[0];
        if (normalDef) {
            return normalDef;
        } else {
            if (allowFallback) {
                return this.getFallbackCallOrStartDef(isProcess, name)
            } else {
                return undefined;
            }
        }
    }
}