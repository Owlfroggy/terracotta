import { ASTNode } from "../ast/astNode.ts";
import { Tag } from "../df/actiondump.ts";
import * as AD from "../df/actiondump.ts";
import { DF_NBT, dfTypeToTC, DFValueType, getCodeblockIdentifier, TargetType } from "../df/constants.ts";
import { PCode } from "../pcode/pcode.ts";
import { Type } from "../typeProcessor/type.ts";
import { TypeProcessor, VariableId, VariableScope } from "../typeProcessor/typeProcessor.ts";
import { tcParseNumber } from "../util/utils.ts";
import * as NBT from "nbtify";
import { FunctionDefinition } from "./definition/function.ts";
import { NamespaceDefinition } from "./definition/namespace.ts";

//=-----------------------------------------------------------=\\
//=- magical ts bs that makes tangibility checks nice to use -=\\
//=-----------------------------------------------------------=\\


export interface TangibleValue extends CodeValue {
    readonly isTangible: AlwaysTangibleFunction
}

declare const alwaysTangible: unique symbol;
interface AlwaysTangibleFunction {
    (this: CodeValue): this is TangibleValue;
    readonly [alwaysTangible]: true;
}
export const ALWAYS_TANGIBLE = function(this: CodeValue): this is TangibleValue {
    return true;
} as AlwaysTangibleFunction;

export const NEVER_TANGIBLE = function(this: CodeValue): this is TangibleValue {
    return false;
};

//=--------------------=\\
//=- abstract classes -=\\
//=--------------------=\\

/**
 * base class which all code values extend from
 */
export abstract class CodeValue {
    constructor(
        public astNode?: ASTNode,
    ) {}

    getType(typeProcessor: TypeProcessor): Type {
        return Type.unknown;
    }

    /** Whether or not this value has a df runtime representation */
    abstract isTangible(): this is TangibleValue

    templateForm(this: TangibleValue): any
    templateForm(this: CodeValue): void
    templateForm() {
        if (!this.isTangible()) {
            throw new Error(`Attempted to call templateForm() on a non-tangible value (type: ${this.constructor.name})`)
        } else {
            throw new Error(`templateForm() was not implemented for value type '${this.constructor.name}'`)
        }
    }

    /** 
     * Returns true if this value compiles to a single code item with a known value.
     * 
     * When called on variables/game values/etc, this returns false since the value could be anything.
     * 
     * When called on anything with % codes, this will return false 
     * (since there's basically a variable contained in there).
     * */
    abstract isCompileTimeConstant(): boolean
}

// /**
//  * used for stuff like namespaces and their methods,
//  * stuff that needs to be evaluated in expressions but
//  * has no item representation in df
//  */
// export abstract class InternalValue extends CodeValue {
//     constructor(astNode?: ASTNode) { super(astNode); }

//     isCompileTimeConstant() { return false; }
// }

// /**
//  * used for actual values like vars, strings, numbers,
//  * anything that does have an actual item representation in diamondfire
//  */
// export abstract class CodeValue extends CodeValue {
//     constructor(astNode?: ASTNode) { super(astNode); }

//     abstract templateForm(): any;
    
//     isCompileTimeConstant() { return true; }
// }

//=-------------------=\\
//=- internal values -=\\
//=-------------------=\\

export class NamespaceValue extends CodeValue {
    private type: Type;
    constructor(
        public namespace: NamespaceDefinition,
        astNode?: ASTNode
    ) { 
        super(astNode); 
        this.type = Type.namespace(namespace);
    }

    isTangible = (): this is TangibleValue => !!this.namespace.flags.isReferenceable;

    getType(typeProcessor: TypeProcessor): Type {
        return this.type;
    }

    isCompileTimeConstant(): boolean {
        return false;
    }

    templateForm() {
        if (this.isTangible()) {
            let name = this.namespace.identifier;
            if (this.namespace.parent) {
                name = this.namespace.getStringifiedPath(".");
            }
            return {
                "id": "txt",
                "data": {
                    "name": name
                },
                "version": AD.VERSIONS.txt,
            };
        } else {
            super.templateForm();
        }
    }
}

export class FunctionValue extends CodeValue {
    constructor(
        public definition: FunctionDefinition,
        public methodCallOf?: CodeValue,
        astNode?: ASTNode
    ) { super(astNode); }

    isTangible = (): this is TangibleValue => !!this.definition.flags.isReferenceable;

    getType(typeProcessor: TypeProcessor): Type {
        return Type.function(this.definition);
    }

    // TODO(namespaces): figure out when this should be true
    isCompileTimeConstant(): boolean {
        return false;
    }

    templateForm() {
        if (this.isTangible()) {
            let name = this.definition.name;
            if (this.definition.parent) {
                name = this.definition.parent.getPrefix() + name;
            }
            return {
                "id": "txt",
                "data": {
                    "name": name
                },
                "version": AD.VERSIONS.txt,
            };
        } else {
            super.templateForm();
        }
    }
}

export class MultiValue extends CodeValue {
    constructor(
        public values: CodeValue[],
        public overflowType: Type,
        astNode?: ASTNode,
    ) { super(astNode); }

    isTangible = NEVER_TANGIBLE;

    isCompileTimeConstant(): boolean {
        return false;
    }
}


/**
 * used to represent void return values of functions
 */
export class EmptyValue extends CodeValue {
    constructor(astNode?: ASTNode) { super(astNode); }

    isTangible = NEVER_TANGIBLE;

    isCompileTimeConstant(): boolean {
        return false;
    }
}

/**
 * used to represent values that could not be compiled
 * (e.g. a non-existant member on a domain)
 * 
 * this is only used for error recovery and will never be
 * present when compiling error-free code
 */
export class MissingValue extends CodeValue {
    constructor(astNode?: ASTNode) { super(astNode); }

    isTangible = NEVER_TANGIBLE;

    isCompileTimeConstant(): boolean {
        return false;
    }
}

//=-------------------=\\
//=- tangible values -=\\
//=-------------------=\\



export class NumberValue extends CodeValue implements TangibleValue {
    constructor(
        public value: string | PCode[],
        astNode?: ASTNode
    ) { super(astNode); }

    getType(typeProcessor: TypeProcessor): Type {
        return Type.num;
    }

    isTangible = ALWAYS_TANGIBLE;

    /**
     * Will throw an error if used on a non-constant number
     */
    toNumber(): number {
        if (typeof this.value == "string") {
            return tcParseNumber(this.value);
        } else {
            throw new Error(`Cannot get numeric value of '${this.value}'`)
        }
    }

    templateForm() {
        return {
            "id": "num",
            "data": {
                "name": typeof this.value == "string" ? this.value : this.value.join("")
            },
            "version": AD.VERSIONS.num,
        };
    }

    isCompileTimeConstant(): this is {value: string} {
        return typeof this.value == "string";
    }

    toString(): string {
        return `num('${this.value}')`;
    }
}
export class StringValue extends CodeValue {
    constructor(
        public value: string | PCode[],
        astNode?: ASTNode
    ) { super(astNode); }

    getType(typeProcessor: TypeProcessor): Type {
        return Type.str;
    }

    isTangible = ALWAYS_TANGIBLE;

    templateForm() {
        return {
            "id": "txt",
            "data": {
                "name": this.toString()
            },
            "version": AD.VERSIONS.txt,
        };
    }

    isCompileTimeConstant(): this is {value: string} {
        return typeof this.value == "string";
    }
    

    toString(): string {
        return typeof this.value == "string" ? this.value : this.value.join("");
    }
}

export class StyledTextValue extends CodeValue {
    constructor(
        public value: string,
        astNode?: ASTNode
    ) { super(astNode); }

    isTangible = ALWAYS_TANGIBLE;

    getType(typeProcessor: TypeProcessor): Type {
        return Type.txt;
    }

    templateForm() {
        return {
            "id": "comp",
            "data": {
                "name": this.value
            },
            "version": AD.VERSIONS.comp,
        };
    }

    // TODO: maybe take percent codes into account?
    isCompileTimeConstant(): boolean {
        return true;
    }

    toString(): string {
        return `txt('${this.value}')`;
    }

}

export class VectorValue extends CodeValue {
    constructor(
        public x: string,
        public y: string,
        public z: string,
        astNode?: ASTNode
    ) { super(astNode); }

    isTangible = ALWAYS_TANGIBLE;

    getType(typeProcessor: TypeProcessor): Type {
        return Type.vec;
    }

    templateForm() {
        return {
            "id": "vec",
            "data": {
                "x": this.x,
                "y": this.y,
                "z": this.z,
            },
            "version": AD.VERSIONS.vec,
        };
    }

    isCompileTimeConstant(): boolean {
        return true;
    }

    toString(): string {
        return `vec(${this.x}, ${this.y}, ${this.z})`;
    }
}

export class LocationValue extends CodeValue {
    constructor(
        public x: string,
        public y: string,
        public z: string,
        public pitch: string,
        public yaw: string,
        astNode?: ASTNode
    ) { super(astNode); }

    isTangible = ALWAYS_TANGIBLE;

    getType(typeProcessor: TypeProcessor): Type {
        return Type.loc;
    }

    templateForm() {
        return {
            "id": "loc",
            "data": {
                "isBlock": false,
                "loc": {
                    "x": this.x,
                    "y": this.y,
                    "z": this.z,
                    "pitch": this.pitch,
                    "yaw": this.yaw,
                }
            },
            "version": AD.VERSIONS.loc,
        };
    }

    isCompileTimeConstant(): boolean {
        return true;
    }

    toString(): string {
        return `loc(${this.x}, ${this.y}, ${this.z}, ${this.pitch}, ${this.yaw})`;
    }
}

export class SoundValue extends CodeValue {
    constructor(
        public sound: string,
        public pitch: number, 
        public volume: number,
        public isCustom: boolean,
        public variant?: string,
        astNode?: ASTNode,
    ) { super(astNode) }

    isTangible = ALWAYS_TANGIBLE;

    getType(typeProcessor: TypeProcessor): Type {
        return Type.snd;
    }

    templateForm() {
        return {
            "id": "snd",
            "data": {
                "pitch": this.pitch,
                "vol": this.volume,
                "sound": this.sound,
                "variant": this.variant,
                "mappingVersion": AD.VERSIONS.sound_mapping
            },
            "version": AD.isSoundIdLegacy(this.sound) ? 0 : AD.VERSIONS.snd,
        }
    }

    isCompileTimeConstant(): boolean {
        return true;
    }
}


export class PotionValue extends CodeValue {
    constructor(
        public effect: string, 
        /** UNLIKE MINECRAFT this is 1-based; value of 0 != level 1 */
        public level: number, 
        /** `1000000` is what df considers 'infinite' */
        public duration: number,
        astNode?: ASTNode,
    ) {super(astNode);}

    isTangible = ALWAYS_TANGIBLE;

    getType(typeProcessor: TypeProcessor): Type {
        return Type.pot;
    }

    templateForm() {
        return {
            "id": "pot",
            "data": {
                "pot": this.effect,
                "dur": this.duration,
                "amp": this.level-1,
                "mappingVersion": AD.VERSIONS.potion_mapping
            },
            "version": AD.isPotionIdLegacy(this.effect) ? 0 : AD.VERSIONS.pot,
        }
    }

    isCompileTimeConstant(): boolean {
        return true;
    }
}

export interface ParticleExtraData {
    rgb?: number,
    colorVariation?: number,
    rgb_fade?: number,

    size?: number,
    sizeVariation?: number,

    x?: number,
    y?: number,
    z?: number,
    motionVariation?: number,

    material?: string,
    roll?: number,
    opacity?: number,
    power?: number,
    time?: number,
    waterBlocks?: number,
    burstImpulse?: number,
}
export class ParticleValue extends CodeValue {
    constructor(
        public particle: string,
        public amount: number,
        public spreadHorizontal: number,
        public spreadVertical: number,
        public data: ParticleExtraData,
        astNode?: ASTNode,
    ) { super(astNode); }

    isTangible = ALWAYS_TANGIBLE;

    getType(typeProcessor: TypeProcessor): Type {
        return Type.par;
    }

    templateForm() {
        return {
            "id": "part",
            "data": {
                "particle": this.particle,
                "cluster": {
                    "amount": this.amount,
                    "horizontal": this.spreadHorizontal,
                    "vertical": this.spreadVertical
                },
                "data": this.data,
                "mappingVersion": AD.VERSIONS.particle_mapping
            },
            "version": AD.isParticleIdLegacy(this.particle) ? 0 : AD.VERSIONS.part,
        }
    }

    isCompileTimeConstant(): boolean {
        return true;
    }
}

export class ItemValue extends CodeValue {
    constructor(
        public id: string,
        public count: number,
        public nbt?: string | undefined,
        astNode?: ASTNode,
        public dfNbt: number = DF_NBT,
    ) {
        super(astNode);
        if (!id.startsWith("minecraft:")) id = "minecraft:" + id;
    }

    isTangible = ALWAYS_TANGIBLE;

    getType(typeProcessor: TypeProcessor): Type {
        return Type.item;
    }

    templateForm() {
        return {
            "id": "item",
            "data": {
                "item": `{count:${this.count}b,DF_NBT:${this.dfNbt},id:"${this.id}",components:${this.nbt ?? "{}"}}`
            },
            "version": AD.VERSIONS.item,
        }
    }

    isCompileTimeConstant(): boolean {
        return true;
    }
}

export class LibraryItemValue extends CodeValue {
    constructor(
        /** this data MUST be valid nbt, always validate nbt before passing it in here */
        public data: string,
        public dfNbt: number,
        public libraryId: string,
        public itemId: string,
        public countOverride?: number,
        astNode?: ASTNode,
    ) {
        super(astNode);
    }

    isTangible = ALWAYS_TANGIBLE;

    getType(typeProcessor: TypeProcessor): Type {
        return Type.item;
    }

    templateForm() {
        let tag = NBT.parse<NBT.CompoundTag>(this.data);
        tag.DF_NBT = this.dfNbt;
        if (this.countOverride) tag.count = this.countOverride;

        return {
            "id": "item",
            "data": {
                "item": NBT.stringify(tag)
            },
            "version": AD.VERSIONS.item,
        }
    }

    isCompileTimeConstant(): boolean {
        return true;
    }
}

export class VariableValue extends CodeValue {
    public isTempVar: boolean = false;

    constructor(
        public name: string | PCode[],
        public scope: VariableScope,
        private explicitType?: Type,
        astNode?: ASTNode
    ) { super(astNode); }

    isTangible = ALWAYS_TANGIBLE;

    getVarId(): VariableId {
        return VariableId.get(this.scope,this.name.toString());;
    }

    /**
     * Returns the stringified form of this variable's name, taking into account
     * the possibility that it might need to stringify pcodes.
     */
    nameString(): string {
        return typeof this.name == "string" ? this.name : this.name.join("");
    }

    getType(typeProcessor: TypeProcessor): Type {
        if (this.explicitType) return this.explicitType;
        if (!this.astNode) return Type.unknown;
        let frame = typeProcessor.getNodeFrame(this.astNode);
        
        // todo: make sure that putting Infinity here isnt as big of a war crime as i think it is
        return frame.getVariableType(this.getVarId(), this.astNode?.startPos ?? Infinity);
    }

    templateForm() {
        let scope = "line";
        switch (this.scope) {
            case VariableScope.GLOBAL:  scope = "unsaved"; break;
            case VariableScope.SAVED:   scope = "saved"; break;
            case VariableScope.LOCAL:   scope = "local"; break;
            case VariableScope.LINE:    scope = "line"; break;
        }
        return {
            "id": "var",
            "data": {
                "name": this.name,
                "scope": scope,
            },
            "version": AD.VERSIONS.var,
        };
    }

    isCompileTimeConstant(): boolean { 
        return false; 
    }

    toString(): string {
        return `var${this.explicitType ? `<${this.explicitType.name}>` : ""}(${this.scope}, '${this.name}')`;
    }
}

export class BucketVariableValue extends CodeValue {
    constructor(
        public bucket: string,
        public name: string,
        /** leave undefined to use default namespace */
        public namespaceAlias?: string,
        astNode?: ASTNode
    ) { super(astNode); }

    isTangible = ALWAYS_TANGIBLE;

    getType(typeProcessor: TypeProcessor): Type {
        return Type.any;
    }

    templateForm() {
        return {
            "id": "bucket_var",
            "data": {
                "name": this.name,
                "key": this.bucket,
                "namespace_type": this.namespaceAlias != undefined ? "ALIAS" : "DEFAULT",
                "namespace_alias": this.namespaceAlias != undefined ? this.namespaceAlias : ""
            },
            "version": AD.VERSIONS.bucket_var,
        };
    }

    isCompileTimeConstant(): boolean { 
        return false; 
    }
}

export class GameValueValue extends CodeValue {
    constructor(
        public value: string,
        public target: TargetType,
        astNode?: ASTNode
    ) {super(astNode);}

    isTangible = ALWAYS_TANGIBLE;

    getType(typeProcessor: TypeProcessor): Type {
        let dfType = AD.gameValues[this.value]?.type;
        if (!dfType) return Type.unknown;
        // console.log(dfType, dfTypeToTC[dfType])
        return dfTypeToTC.get(dfType)!;
    }

    templateForm() {
        return {
            "id": "g_val",
            "data": {
                "type": this.value,
                "target": this.target
            },
            "version": AD.VERSIONS.g_val,
        };
    }

    isCompileTimeConstant(): boolean { 
        return false; 
    }
}

export class ParameterValue extends CodeValue {
    constructor(
        public name: string,
        public type: string,
        public plural: boolean,
        public optional: boolean,
        public defaultValue: CodeValue | null,
        astNode?: ASTNode,
    ) { super(astNode); }

    isTangible = ALWAYS_TANGIBLE;

    getType(typeProcessor: TypeProcessor): Type {
        throw new Error("Attempted to get type of a parameter value");
    }

    templateForm() {
        return {
            "id": "pn_el",
            "data": {
                "name": this.name,
                "type": this.type,
                "default_value": this.defaultValue != null ? this.defaultValue.templateForm() : undefined,
                "plural": this.plural,
                "optional": this.optional
            },
            "version": AD.VERSIONS.pn_el,
        }
    }

    isCompileTimeConstant(): boolean {
        return true;
    }
}

export class ActionTagValue extends CodeValue {
    constructor(
        public definition: Tag,
        public option: string,
        public variable?: VariableValue,
        astNode?: ASTNode
    ) {
        super(astNode);
    }

    isTangible = ALWAYS_TANGIBLE;

    getType(typeProcessor: TypeProcessor): Type {
        throw new Error("Attempted to get type of an action tag value");
    }

    templateForm() {
        return {
            "item": {
                "id": "bl_tag",
                "data": {
                    "tag": this.definition.name,
                    "option": this.option,
                    "block": getCodeblockIdentifier(this.definition.codeblock),
                    "action": this.definition.action,
                    "variable": this.variable?.templateForm(),
                },
                "version": AD.VERSIONS.bl_tag,
            },
            "slot": this.definition.chestSlot
        };
    }

    isCompileTimeConstant() { return this.variable == undefined; }
}