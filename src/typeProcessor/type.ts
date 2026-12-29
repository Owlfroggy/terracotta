import { Definition } from "../compiler/definition/base.ts";
import { FunctionDefinition } from "../compiler/definition/function.ts";
import { NamespaceDefinition } from "../compiler/definition/namespace.ts";
import { canFuncBeMethod, getNamespaceMemberType } from "../compiler/namespace/utils.ts";
import { TypeProcessor } from "./typeProcessor.ts";

// NOTE: this gets populated after this file is done running,
// when creating types in this file you cannot rely on this being filled out.
// export const TYPE_NAMESPACES: {[typeName: string]: NamespaceDefinition} = {};

export type FuncTypeData = {
    definition: FunctionDefinition;
}

export type NamespaceTypeData = {
    namespace: NamespaceDefinition;
}

export type VarTypeData = {
    varType: Type,
}

export type ListTypeData = {
    genericType: Type,
    /** 
     * NOTE: this is ZERO-INDEXED! 
     * To get the type of a dfindex, you have to do dfindex - 1
     * */
    indexTypes: Type[],
}

export type DictTypeData = {
    genericType: Type,
    keyTypes: {[key: string]: Type},
    keyDescriptions: {[key: string]: string},
}

export type MultiValueTypeData = {
    types: Type[],
    /** Set this to void for no overflow type */
    overflowType: Type,
}

export type TypeExtraData = FuncTypeData | NamespaceTypeData | ListTypeData | DictTypeData | MultiValueTypeData | VarTypeData | null;

export type TypeConstructor<F extends ((...args: any[]) => Type)> = F & {
    constructsType: string
    subTypeCount: number
    matches: (Type) => boolean
}

export class Type {
    /** types that variables can store */
    public static assignableTypes: Set<string> = new Set([
        'any', 'num', 'str', 'txt', 'list', 'dict', 'item', 'loc', 'vec', 'pot', 'par', 'snd', 'dialog',
        'function', 'namespace'
    ])

    private static makeTypeConstructor<F extends (...args: any[]) => Type>(typeName: string, subTypeCount: number, constructor: F): TypeConstructor<F> {
        let c = constructor as TypeConstructor<F>;
        c.constructsType = typeName;
        c.subTypeCount = subTypeCount;
        c.matches = (other: Type) => {
            return typeName == ((other as any).constructsType ?? other.name);
        };
        return c;
    }

    public static any = new Type('any');
    public static num = new Type('num');
    public static str = new Type('str');
    public static txt = new Type('txt');
    public static item = new Type('item');
    public static loc = new Type('loc');
    public static vec = new Type('vec');
    public static pot = new Type('pot');
    public static par = new Type('par');
    public static snd = new Type('snd');
    public static dialog = new Type('dialog');
    public static unknown = this.any; // just in case unknown type ever needs to be separated

    // type is created in this way (as opposed to using makeTypeConstructor) so 
    // that only one object representing the void type ever has to be created
    public static void = new Type('void');
    
    public static var = this.makeTypeConstructor(
        'var', 1,
        (varType: Type) => {
            let stringify = () => {
                if (varType.matches(Type.any)) {
                    return `var`;
                } else {
                    return `var[${varType}]`;
                }
            }
            let strictMatchCallback = (other: Type) => {
                if (other.matches(Type.var)) {
                    let otherData = other.data as VarTypeData;
                    return varType.strictlyMatches(otherData.varType);
                }
                return false;
            }
            return new Type('var', {strictMatchCallback, stringify, data: {varType}});
        }
    );

    public static list = this.makeTypeConstructor(
        'list', 1,
        (genericType: Type, indexTypes: Type[] = []) => {
            let getMemberType = (m?: string | number) => {
                if (typeof m == 'number') {
                    // account for df lists being 1-indexed
                    let realIndex = m - 1;
                    if (realIndex < indexTypes.length && realIndex >= 0) {
                        return indexTypes[realIndex];
                    }
                }
                return getWidestType(...indexTypes, genericType);
            }
            let stringify = () => {
                if (indexTypes.length > 0) {
                    let genericAddon = "";
                    if (!genericType.matches(Type.void)) {
                        genericAddon = `, ${genericType}...`;
                    }
                    return `[${indexTypes.join(", ")}${genericAddon}]`
                } else {
                    return `list[${genericType}]`;
                }
            }
            let strictMatchCallback = (other: Type) => {
                if (other.matches(Type.list)) {
                    let otherData = other.data as ListTypeData;
                    // make sure theres the same number of index types
                    if (indexTypes.length != otherData.indexTypes.length)
                        return false;
                    // make sure the index types all match
                    for (let i = 0; i < indexTypes.length; i++) {
                        if (!indexTypes[i].strictlyMatches(otherData.indexTypes[i]))
                            return false;
                    }
                    // make sure generic type matches
                    return genericType.strictlyMatches(otherData.genericType);
                }
                return false;
            }
            let assignabilityCallback = (to: Type) => {
                if (to.matches(Type.var)) to = (to.data as VarTypeData).varType;
                if (to.matches(Type.any)) return true;
                if (!to.matches(Type.list)) return false;
                let toData = to.data as ListTypeData;

                //=- compare index types -=\\
                for (let i = 0; i < Math.max(toData.indexTypes.length, indexTypes.length); i++) {
                    // if to requires an index type that assignee can't guarantee, fail out
                    if (i > indexTypes.length-1) return false;

                    let toSubtype = toData.indexTypes[i] ?? toData.genericType;
                    let assigneeSubtype = indexTypes[i] ?? genericType;
                    if (!assigneeSubtype.isAssignableTo(toSubtype)) return false;
                }

                //=- compare generic types -=\\
                if (genericType != Type.void) {
                    if (!genericType.isAssignableTo(toData.genericType)) return false;
                }

                return true;
            }
            return new Type('list', {getMemberType, strictMatchCallback, assignabilityCallback, stringify, data: {genericType, indexTypes}});
        }
    );

    public static dict = this.makeTypeConstructor(
        'dict', 1,
        (genericType: Type, keyTypes: {[key: string]: Type} = {}, keyDescriptions: {[key: string]: string} = {}) => {
            let getMemberType = (m?: string | number) => {
                if (typeof m == 'string' && m in keyTypes) {
                    return keyTypes[m];
                }
                return getWidestType(...Object.values(keyTypes), genericType);
            }
            let stringify = () => {
                let keyTypeEntries = Object.entries(keyTypes);
                if (keyTypeEntries.length > 0) {
                    let genericAddon = "";
                    if (!genericType.matches(Type.void)) {
                        genericAddon = `, ${genericType}...`;
                    }
                    let entryStrings = keyTypeEntries.map(
                        ([key, type]) => `${key}: ${type}`
                    );
                    return `{${entryStrings.join(", ")}${genericAddon}}`
                } else {
                    return `dict[${genericType}]`;
                }
            }
            let strictMatchCallback = (other: Type) => {
                if (other.matches(Type.dict)) {
                    let otherData = other.data as DictTypeData;

                    // make sure all keys exist in both dicts and have the same type
                    for (const key of [...Object.keys(keyTypes), ...Object.keys(otherData.keyTypes)]) {
                        if (!(key in keyTypes)) return false;
                        if (!(key in otherData.keyTypes)) return false;
                        if (!keyTypes[key].strictlyMatches(otherData.keyTypes[key])) return false;
                    }

                    // make sure generic type matches
                    return genericType.strictlyMatches(otherData.genericType);
                }
                return false;
            }
            let assignabilityCallback = (to: Type) => {
                if (to.matches(Type.var)) to = (to.data as VarTypeData).varType;
                if (to.matches(Type.any)) return true;
                if (!to.matches(Type.dict)) return false;

                let toData = to.data as DictTypeData;

                //=- compare key types -=\\
                for (let key of Object.keys({...keyTypes, ...toData.keyTypes})) {
                    // if to requires a key type that assignee can't guarantee, fail out
                    if (!(key in keyTypes)) return false;

                    let toSubtype = toData.keyTypes[key] ?? toData.genericType;
                    let assigneeSubtype = keyTypes[key] ?? genericType;
                    if (!assigneeSubtype.isAssignableTo(toSubtype)) return false;
                }

                //=- compare generic types -=\\
                if (genericType != Type.void) {
                    if (!genericType.isAssignableTo(toData.genericType)) return false;
                }

                return true;
            }
            let members = Object.keys(keyTypes);
            let getMembers = () => members;
            return new Type('dict', {getMemberType, getMembers, strictMatchCallback, assignabilityCallback, stringify, data: {genericType, keyTypes, keyDescriptions}})
        }
    );

    public static function = this.makeTypeConstructor(
        'function', 0,
        (definition: FunctionDefinition) => {
            let stringify = () => {
                return definition.toTypeString();
            }

            function compare(to: Type, comparatorKey: "strictlyMatches" | "isAssignableTo") {
                if (!to.matches(Type.function)) return false;
                let otherDef = (to.data as FuncTypeData).definition;
                if (definition.signatures.length != otherDef.signatures.length) return false;
                if (!!definition.flags.isProcess != !!otherDef.flags.isProcess) return false;

                for (let s = 0; s < definition.signatures.length; s++) {
                    let thisSig = definition.signatures[s];
                    let otherSig = otherDef.signatures[s];
                    if (thisSig.params.length != otherSig.params.length) return false;
                    for (let p = 0; p < thisSig.params.length; p++) {
                        let thisParam = thisSig.params[p];
                        let otherParam = otherSig.params[p];
                        if (thisParam.name != otherParam.name) return false;
                        if (!thisParam.type[comparatorKey](otherParam.type)) return false;
                        if (thisParam.optional != otherParam.optional) return false;
                        if (thisParam.plural != otherParam.plural) return false;
                    }
                }

                if (!definition.defaultReturnType[comparatorKey](otherDef.defaultReturnType)) return false;

                return true;
            }
            let strictMatchCallback = (to: Type) => compare(to, "strictlyMatches");
            let assignabilityCallback = (to: Type) => {
                if (to.matches(Type.var)) to = (to.data as VarTypeData).varType;
                if (to.matches(Type.any)) return true;
                return compare(to, "isAssignableTo");
            };
            
            return new Type('function', {strictMatchCallback, assignabilityCallback, stringify, data: {definition}});
        }
    );

    public static namespace = this.makeTypeConstructor(
        'namespace', 0,
        (namespace: NamespaceDefinition) => {
            let stringify = () => {
                return namespace.toTypeString();
            }
            let getPropertyType = (m: string) => getNamespaceMemberType(namespace, m)
            let getPropertyDefinition = (m: string) => {
                let def = namespace.getMember(m);
                if (def?.isPropertyDefinition() && def.valueExclusive) return null;
                return def ?? null;
            }

            let getMemberType = (m?: string | number) => {
                if (typeof m == "number") return Type.void;
                if (namespace.schema) {
                    return namespace.getSchemaTypeOfMember("");
                } else {
                    if (m == undefined) return Type.void;
                    return getPropertyType(m);
                }
                return Type.void;
            }

            let properties = Object.keys(namespace.members)
                .filter(k => {
                    let member = namespace.getMember(k);
                    return !(member?.isPropertyDefinition() && member?.valueExclusive) 
                });
            let getProperties = () => properties;

            function compare(to: Type, comparatorKey: "strictlyMatches" | "isAssignableTo") {
                if (!to.matches(Type.namespace)) return false;
                let otherDef = (to.data as NamespaceTypeData).namespace;
                if (otherDef.flags.acceptsAnything) return true;

                // for namespaces to be compatible, they either both have a schema
                // or both don't have a schema
                if (!!namespace.schema != !!otherDef.schema) return false;
                if (namespace.schema && !namespace.schema[comparatorKey](otherDef.schema!)) return false;

                let thisMemberKeys = Object.keys(namespace.members);
                let otherMemberKeys = Object.keys(otherDef.members);

                if (!namespace.schema && thisMemberKeys.length != otherMemberKeys.length) return false;
                
                let keysToCheck = namespace.schema ? otherMemberKeys : new Set([...thisMemberKeys, ...otherMemberKeys]);
                for (const key of keysToCheck) {
                    let thisMember = namespace.getMember(key);
                    let otherMember = otherDef.getMember(key);
                    if (!thisMember || !otherMember) return false;
                    if (thisMember.isFunctionDefinition() && otherMember.isFunctionDefinition()) {
                        if (!Type.function(thisMember)[comparatorKey](Type.function(otherMember)))
                            return false;
                    } else if (thisMember.isNamespaceDefinition() && otherMember.isNamespaceDefinition()) {
                        if (!Type.namespace(thisMember)[comparatorKey](Type.namespace(otherMember)))
                            return false;
                    } else if (thisMember.isNamespaceVariableDefinition() && otherMember.isNamespaceVariableDefinition()) {
                        if (!thisMember.type[comparatorKey](otherMember.type))
                            return false;
                    } else {
                        return false;
                    }
                }

                return true;
            }
            let strictMatchCallback = (to: Type) => compare(to, "strictlyMatches");
            let assignabilityCallback = (to: Type) => {
                if (to.matches(Type.var)) to = (to.data as VarTypeData).varType;
                if (to.matches(Type.any)) return true;
                return compare(to, "isAssignableTo");
            };

            return new Type('namespace',{getMemberType, getPropertyType, getPropertyDefinition, getProperties, strictMatchCallback, assignabilityCallback, stringify, data: {namespace}})
        }
    );

    public static multivalue = this.makeTypeConstructor(
        'multivalue', 0,
        (types: Type[], overflowType: Type) => {
            let stringify = () => {
                return types.join(", ");
            }
            let strictMatchCallback = (other: Type) => {
                return false;
            }
            let getMemberType = (member?: string | number) => {
                if (typeof member == "string" || member == undefined) return Type.void;
                return types[member-1] ?? Type.void;
            }
            return new Type('multivalue', {strictMatchCallback, stringify, getMemberType, data: {types, overflowType}});
        }
    );

    public readonly assignable: boolean;
    public readonly getMemberType = (m?: string | number) => Type.unknown;
    /** Returns a `string[]` containing all member names, or `null` if this type does not allow property access */
    public readonly getMembers: () => (string[] | null) = () => null;
    
    // default behavior: grab methodable functions from this type's namespace, if applicable
    // also grab property definitions that apply to values
    public readonly getProperties = (typeProcessor: TypeProcessor): (string[] | null) => {
        const namespace = typeProcessor.globalNamespace.namespaces[this.name]?.[0];
        if (!namespace) return null;
        let props: string[] = [];
        for (const [name, member] of namespace.iterateMembers()) {
            if (
                (member?.isFunctionDefinition() && canFuncBeMethod(member, this))
                || (member?.isPropertyDefinition() && member.valueExclusive)
            ) {
                props.push(name);
            }
        }
        return props;
    };
    public readonly getPropertyType = (p: string, typeProcessor: TypeProcessor) => {
        let namespace = typeProcessor.globalNamespace.namespaces[this.name]?.[0];
        if (!namespace) return Type.void;
        if (!(p in namespace.members)) return Type.void;
        return getNamespaceMemberType(namespace, p);
    };
    // TODO(namespaces): update this to use paths instead?
    public readonly getPropertyDefinition = (p: string, typeProcessor: TypeProcessor): Definition | null => {
        return typeProcessor.globalNamespace.namespaces[this.name]?.[0]?.getMember(p) ?? null;
    }

    public readonly data: TypeExtraData

    constructor(
        public readonly name: string,
        {getMemberType, getMembers, getPropertyType, getPropertyDefinition, getProperties, strictMatchCallback, assignabilityCallback, stringify, data = null}: {
            getMemberType?: (member?: string | number) => Type,
            getMembers?: () => (string[] | null),
            getPropertyType?: (p: string) => Type;
            getPropertyDefinition?: (p: string) => Definition | null,
            getProperties?: () => (string[] | null);
            strictMatchCallback?: (other: Type) => boolean,
            assignabilityCallback?: (to: Type) => boolean,
            stringify?: () => string,
            data?: TypeExtraData
        } = {}
    ) {
        if (getMemberType) this.getMemberType = getMemberType;
        if (getMembers) this.getMembers = getMembers;
        if (getPropertyType) this.getPropertyType = getPropertyType;
        if (getPropertyDefinition) this.getPropertyDefinition = getPropertyDefinition
        if (getProperties) this.getProperties = getProperties;
        if (strictMatchCallback) this.strictlyMatches = strictMatchCallback;
        if (assignabilityCallback) this.isAssignableTo = assignabilityCallback;
        if (stringify) {
            this.toString = stringify;
            this[Symbol.toPrimitive] = stringify;
        }
        this.data = data;
    }

    toString() {
        return this.name;
    }
    [Symbol.toPrimitive] = this.toString;

    /** Only compares type names, does not compare contents/generic subtypes */
    matches = (other: Type | TypeConstructor<(...args: any[]) => Type>) => {
        return this.name == ((other as any).constructsType ?? other.name);
    };

    // this method is overridden by types that have subtypes
    /** Does take subtypes into account */
    strictlyMatches = (other: Type) => {
        return this.matches(other)
    }

    // this method is overridden by types that have special assignability behavior
    isAssignableTo = (to: Type) => {
        if (to.matches(Type.var)) to = (to.data as VarTypeData).varType;
        if (to.matches(Type.any)) return true;
        return this.strictlyMatches(to);
    }
}

// TODO: when we get unions, make this work better
export function getWidestType(...types: Type[]): Type {
    let widestType = Type.void;
    for (let t of types) {
        if (t.matches(Type.void)) continue;
        if (widestType.matches(Type.void)) {
            widestType = t;
        }
        else if (t.isAssignableTo(widestType)) {
            // keep the type
        } 
        else if (widestType.isAssignableTo(t)) {
            // if t isn't assignable to the old widest but the old widest 
            // is assignable to t, that means t is the new widest type
            widestType = t;
        }
        else if (t.matches(Type.list) && widestType.matches(Type.list)) {
            // handle generic types of lists better
            let tData = t.data as ListTypeData;
            let wData = widestType.data as ListTypeData;
            widestType = Type.list(getWidestType(
                ...tData.indexTypes, tData.genericType, 
                ...wData.indexTypes, wData.genericType
            ));
        }
        else if (t.matches(Type.dict) && widestType.matches(Type.dict)) {
            // handle generic types of dicts better
            // TODO: if dicts declare the same keys but those keys have different types, keep the known structure
            let tData = t.data as DictTypeData;
            let wData = widestType.data as DictTypeData;
            widestType = Type.dict(getWidestType(
                ...Object.values(tData.keyTypes), tData.genericType, 
                ...Object.values(wData.keyTypes), wData.genericType
            ));
        }
        else {
            // if the types are incompatible, just fall back to any and call it a day
            widestType = Type.any;
            break;
        }
    }
    return widestType;
}