
import { NumberValue, StringValue, VectorValue } from "../compiler/codeValue.ts";
import * as fs from "node:fs/promises"
import { pathToFileURL } from "node:url";
import { DATA_PATH } from "../util/fileUtils.ts";

const ITEM_IDS_JSON   = JSON.parse((await Deno.readTextFile( pathToFileURL(DATA_PATH+"item_ids.json") )).toString())
export const VALID_ITEM_IDS: Set<string> = new Set(ITEM_IDS_JSON);
const BLOCK_IDS_JSON   = JSON.parse((await Deno.readTextFile( pathToFileURL(DATA_PATH+"block_ids.json") )).toString())
export const VALID_BLOCK_IDS: Set<string> = new Set(BLOCK_IDS_JSON);
/** contains block and item ids in the same set for when particles don't know what to allow */
export const BLOCK_OR_ITEM_IDS: Set<string> = new Set([...ITEM_IDS_JSON,...BLOCK_IDS_JSON]);

//controls which set var actions go into which domains
//! IF A SET_VAR ACTION ISN'T PRESENT IN THIS TABLE IT WON'T BE ACCESSIBLE AT ALL !
export const TYPE_DOMAIN_ACTIONS = {
    var: [
        //stuff in var category
        "=","RandomValue","PurgeVars",
        
        "RGBColor","HSBColor","HSLColor","GetColorChannels","WebResponse","DecimalRGB",
        //other stuff
        "JsonToValue", "ValueToJson",
    ],
    game: [
        //stuff in world category
        "GetBlockType","GetBlockData","GetAllBlockData","GetBlockGrowth","GetBlockPower","GetLight"," GetSignText ","ContainerName","ContainerLock","GetContainerItems","GetLecternBook","GetLecternPage","Raycast","GetBlockShape","GetBlockDrops","GetBlockSound",
        //stuff in misc category
        "BlockHardness","BlockResistance",
    ],
    bvar: ["LoadedBuckets", "LoadBucket", "SaveBucket", "SaveUnloadBucket", "GetBucketVar", "PurgeBucket", "GetBucketVars"],
    num: ["+", "-", "x", "/", "%", "+=", "-=", "Exponent", "Root", "Logarithm", "ParseNumber", "AbsoluteValue", "ClampNumber", "WrapNum", "Average", "RandomNumber", " RoundNumber ", "MinNumber", "MaxNumber", "NormalRandom", "Sine", "Cosine", "Tangent", "Noise", "GradientNoise", "CellularNoise", "ValueNoise", "Bitwise", "BounceNum", "ArcTangent2", "Interpolate", ],
    str: ["String", "ReplaceString", "RemoveString", "TrimString", "SplitString", "SetCase", "StringLength", "RepeatString", "FormatTime", "TranslateColors", "Base64Decode", "Base64Encode", "GzipDecompress", "GzipCompress", "SanitizeTags", "BytesToString", "StringToBytes", "AllRegexGroups", "GetRegexGroup", "NamedRegexGrps", "IndexOfSubstring", "SegmentString", "AllRegexMatches"],
    txt: ["StyledText", "ClearFormatting", "GetMiniMessageExpr", "ParseMiniMessage", "TrimStyledText", "ContentLength"],
    loc: ["GetCoord", "SetCoord", "SetAllCoords", "ShiftOnAxis", "ShiftAllAxes", "ShiftInDirection", "ShiftAllDirections", "ShiftToward", "ShiftOnVector", "GetDirection", " SetDirection ", "ShiftRotation", "FaceLocation", "AlignLoc", "Distance", "GetCenterLoc", "RandomLoc", "ClampLoc"],
    item: ["GetItemType", "SetItemType", " GetItemName ", " SetItemName ", " GetItemLore ", "GetLoreLine", " SetItemLore ", "GetItemAmount", "SetItemAmount", "GetMaxAmount", "GetItemDura", "SetItemDura", "SetBreakability", " GetItemEnchants ", " SetItemEnchants ", "AddItemEnchant", "RemItemEnchant", "ClearEnchants", "GetHeadOwner", " SetHeadTexture ", " GetBookText ", "SetBookText", "GetItemTag", "GetAllItemTags", "SetItemTag", "RemoveItemTag", "ClearItemTag", "GetItemEffects", "SetItemEffects", "GetCanPlaceOn", "SetCanPlaceOn", "GetCanDestroy", "SetCanDestroy", "GetItemRarity", "GetLodestoneLoc", "SetLodestoneLoc", "SetArmorTrim", "GetItemColor", "SetItemColor", " GetItemAttribute ", " AddItemAttribute ", "SetMapTexture", "SetMaxAmount", "GetBlockByMCTag", "GetItemByMCTag", "SetItemGlowing", "AddItemToolRule", "SetItemMaxDura", "SetItemTool", "SetItemHideTooltip", "AddItemLore", " RemoveItemAttrs ", "ClearItemAttrs", "GetCrossbowProj", "SetCrossbowProj", "SetBundleItems", "SetBreakSound", "SetConsumable", "GetItemLeftover", "SetModelDataNums", "SetItemRarity", "GetBundleItems", "SetModelDataStrs", "GetModelDataStrs", "SetItemLeftover", "SetItemModel", "GetTooltipStyle", "GetModelDataNums", "GetBreakSound", "SetItemWeapon", "GetConsumable", "HiddenComponents", "GetItemModel", "SetAllItemTags", "GetItemWeapon", "SetTooltipStyle", "GetConsumable", "SetConsumable", "GetAllItems", "SetBookGen", "SetBookSigned","GetBookTitle","SetBookTitle","SetBookAuthor","SetPotSherds","GetBookAuthor","GetBookGen","SetUseCooldown","GetUseCooldown","SetItemCdGroup","GetItemCdGroup"],
    list: ["CreateList", "AppendValue", "AppendList", "GetListValue", "PopListValue", "SetListValue", "GetValueIndex", "ListLength", "InsertListValue", "RemoveListValue", "RemoveListIndex", "DedupList", "TrimList", "SortList", "ReverseList", "RandomizeList", "FlattenList", "DestructureList", "JoinString", "SegmentList", "JoinStyledText"],
    dict: ["CreateDict", "SetDictValue", "GetDictValue", "GetDictSize", "RemoveDictEntry", "ClearDict", "GetDictKeys", "GetDictValues", "AppendDict", "SortDict"],
    par: ["GetParticleType", "SetParticleType", "GetParticleAmount", "SetParticleAmount", "GetParticleSprd", "SetParticleSprd", "GetParticleSize", "SetParticleSize", "GetParticleMat", "SetParticleMat", "GetParticleColor", "SetParticleColor", "GetParticleMotion", "SetParticleMotion", "GetParticleRoll", "SetParticleRoll", "SetParticleOpac", "GetParticleOpac", "GetParticleFade", "SetParticleFade", "GetParticleDur", "SetParticleDur", "SetParticlePower", "GetParticlePower", " SetParticleType ", " GetParticleType "],
    vec: ["Vector", "VectorBetween", "GetVectorComp", "SetVectorComp", "GetVectorLength", "SetVectorLength", "MultiplyVector", "AddVectors", "SubtractVectors", "AlignVector", "RotateAroundAxis", "RotateAroundVec", "ReflectVector", "CrossProduct", "DotProduct", "DirectionName", "RotationVector", "RandomVector", "SwapVectorComp", "ClampVector"],
    pot: ["GetPotionType", "SetPotionType", "GetPotionAmp", "SetPotionAmp", "GetPotionDur", "SetPotionDur", " SetPotionType ", " GetPotionType "],
    snd: ["GetSoundType", "SetSoundType", "GetSoundVariant", "SetSoundVariant", "GetCustomSound", "SetCustomSound", "GetSoundPitch", "SetSoundPitch", "GetSoundVolume", "SetSoundVolume", " SetSoundType ", " GetSoundType "],
    dialog: ["DialogColumns","CreateDialog","RemDialogInputID","DialogInputBool","DialogInputOption","DialogInputRange","DialogInputText","AddDialogButton","DialogTitle","SetDialogType","DialogBodyText","DialogBodyItem"],
}

//controls which if var actions go into which domains
//! IF A IF_VAR ACTION ISN'T PRESENT IN THIS TABLE IT WON'T BE ACCESSIBLE AT ALL !
export const TYPE_DOMAIN_CONDITIONS = {
    var: ["=", "!=", " InRange ", "VarExists", "VarIsType", "ValueIsEmpty"],
    game: [],
    bvar: [],
    num: [">=", ">", "<=", "<"],
    str: ["StringMatches", "Contains", "StartsWith", "EndsWith", "IsFiltered"],
    txt: [],
    loc: ["LocIsNear"],
    item: ["ItemEquals", "ItemIsBlock", "BlockIsSolid", "ItemHasTag", "ItemHasEnchant", "ItemIsUnbreakable", "IsTooltipVisible"],
    list: ["ListContains", "ListValueEq", "ListSizeEquals"],
    dict: ["DictHasKey", "DictHasKeys", "DictValueEquals"],
    par: [],
    vec: [],
    pot: [],
    snd: [],
    dialog: [],
}

// actions which should be forced into the event namespace as opposed to the game namespace
// covers both actions, if conditions and game values
export const FORCED_EVENT_ACTIONS = [
    "AttackIsCrit","EventChunkNew","CmdArgEquals","CommandEquals","IsSigningBook","DialogInputTrue",
    "Click Dialog Event Dialog ID","Click Dialog Event Button ID"
];

// keys are actions which should be hidden from autocomplete but still usable
// values are the deprecation message
export const DEPRECATED_ACTIONS = {
    // actions that work on names instead of ids/keys
    "GetParticleType":  "This may not work with the newest particle types and could break at any time.\n\nUse `par.getId()` instead.",
    "SetParticleType":  "This may not work with the newest particle types and could break at any time.\n\nUse `par.setId()` instead.",
    "GetSoundType":     "This may not work with the newest sounds and could break at any time.\n\nUse `snd.getId()` instead.",
    "SetSoundType":     "This may not work with the newest sounds and could break at any time.\n\nUse `snd.setId()` instead.",
    "GetPotionType":    "This may not work with the newest potion effects and could break at any time.\n\nUse `pot.getId()` instead.",
    "SetPotionType":    "This may not work with the newest potion effects and could break at any time.\n\nUse `pot.setId()` instead.",
    "GetCustomSound":   "This is no longer supported by DiamondFire and could break at any time.\n\nUse `snd.getId()` instead.",
    "SetCustomSound":   "This is no longer supported by DiamondFire and could break at any time.\n\nUse `snd.setId()` instead.",
};

//controls which select actions go with the select/filter keywords
//! IF A SELECTION ACTION ISN'T PRESENT IN THESE TABLES IT WON'T BE ACCESSIBLE AT ALL !
//df name
export const CREATE_SELECTION_ACTION_LIST = ["RandomPlayer","LastEntity","EntityName","PlayerName","AllEntities","Reset","EventTarget","EntitiesCond","AllPlayers","Invert","PlayersCond","EntityUUID"]
export const FILTER_SELECTION_ACTION_LIST = ["FilterRandom","FilterDistance","FilterRay","FilterCondition","FilterSort"]

// select/filter actions which should be invertible by putting a ! in front of the action name
export const INVERTIBLE_SELECT_ACTIONS = ["PlayerName","EntityName","PlayersCond","EntitiesCond","EntityUUID","FilterCondition"];

// strings in here will cause variables with that name to throw an error about shadowing
// strings in here will also show up as keyword autocomplete items
export const KEYWORDS = [
    "lscancel", "playerevent", "entityevent", "gameevent", "function", "process", "declare", "import",
    "call", "start",
    "return", "break", "continue",
    "global", "saved", "local", "line",
    "for", "repeat", "if", "else", "while", "do",
    "perselected",
    "as", "to", "in", "on",
    "select", "filter",
];

/** 
 * also serves as a registry of valid particle field names.
 * for that reason, all particle fields must be present here
 *  */
export const PARTICLE_FIELD_DEFAULTS = {
    amount: new NumberValue("1"),
    spreadHoriz: new NumberValue("0"),
    spreadVert: new NumberValue("0"),
    motion: new VectorValue("1", "0", "0"),
    motionVariation: new NumberValue("100"),
    color: new StringValue("#FF0000"),
    colorVariation: new NumberValue("0"),
    fadeColor: new StringValue("#000000"),
    material: new StringValue("oak_log"),
    size: new NumberValue("1"),
    sizeVariation: new NumberValue("0"),
    roll: new NumberValue("0"),
    opacity: new NumberValue("100"),
    power: new NumberValue("1"),
    duration: new NumberValue("20"),
    waterBlocks: new NumberValue("2"),
    burstImpulse: new NumberValue("1.5"),
}

/** only includes stuff that goes on the second-level data object */
export const DF_PAR_FIELD_TO_TC: {[dfName: string]: string} = {
    "Motion": "motion",
    "Motion Variation": "motionVariation",
    "Color": "color",
    "Fade Color": "fadeColor",
    "Color Variation": "colorVariation",
    "Material": "material",
    "Size": "size",
    "Size Variation": "sizeVariation",
    "Roll": "roll",
    "Opacity": "opacity",
    "Power": "power",
    "Duration": "duration",
    "Water Blocks": "waterBlocks",
    "Burst Impulse": "burstImpulse",
}

/** whether or not a particle's material field uses block ids or item ids */
export const PAR_MATERIAL_FIELD_TYPES = {
    "item": VALID_ITEM_IDS,
    "dust_pillar": VALID_BLOCK_IDS,
    "falling_dust": VALID_BLOCK_IDS,
    "block_marker": VALID_BLOCK_IDS,
    "block": VALID_BLOCK_IDS,
    "block_crumble": VALID_BLOCK_IDS,
}

export const TYPE_DESCRIPTIONS = {
    "str": "A series of characters which is highly manipulatable. Recommended for variable operations.",
    "txt": "Text with extra formatting via MiniMessage tags such as <color>. Recommended for text displayed through chat, item names, and others.",
    "num": "Represents a number of an integer or decimal. It can have up to 3 decimal places.",
    "loc": "Represents a location in the plot. [0,0,0] points to the north-west bottom corner of the plot.",
    "vec": "A vector consists of X, Y, and Z values. Used for multiple purposes such as representing a direction, motion, or an offset.\n\nVectors use floating point values, meaning they have higher precision than standard numbers.",
    "snd": "Represents a Minecraft sound.",
    "par": "Represents a particle effect with customizable parameters.",
    "pot": "Represents a potion effect with custom amplifier and duration.",
    "list": "Contain a list of values. **List indicies start at 1, not 0.**",
    "dict": "Consist of key/value pairs. All keys are stored as strings. The order of keys is preserved.",
}