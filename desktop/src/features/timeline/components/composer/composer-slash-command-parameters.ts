import type {
  SlashCommandParameter,
  SlashCommandParameterAutocomplete,
  SlashCommandParameterType,
  SlashCommandParameterValidation,
} from "./composer-slash-command-types";

export const MATRIX_USER_ID_PATTERN = /^@[A-Za-z0-9._=\-/+]+:[A-Za-z0-9.-]+(?::\d+)?$/;
const MATRIX_SERVER_NAME_PATTERN_SOURCE = String.raw`(?:[A-Za-z0-9.-]+|\[[0-9A-Fa-f:.]+\])(?::\d+)?`;
const MATRIX_VIA_QUERY_PATTERN_SOURCE = String.raw`(?:\?via=${MATRIX_SERVER_NAME_PATTERN_SOURCE}(?:&via=${MATRIX_SERVER_NAME_PATTERN_SOURCE})*)?`;
const MATRIX_ROOM_ID_PATTERN_SOURCE = String.raw`![^\s?]+${MATRIX_VIA_QUERY_PATTERN_SOURCE}`;
const MATRIX_ROOM_ALIAS_PATTERN_SOURCE = String.raw`#[^\s:?]*:${MATRIX_SERVER_NAME_PATTERN_SOURCE}${MATRIX_VIA_QUERY_PATTERN_SOURCE}`;
const MATRIX_ROOM_OR_ALIAS_PATTERN_SOURCE = String.raw`(?:${MATRIX_ROOM_ID_PATTERN_SOURCE}|${MATRIX_ROOM_ALIAS_PATTERN_SOURCE})`;

export const MATRIX_ROOM_ADDRESS_PATTERN = new RegExp(
  String.raw`^${MATRIX_ROOM_OR_ALIAS_PATTERN_SOURCE}$`,
  "u",
);
export const MATRIX_TO_ROOM_ADDRESS_PATTERN = new RegExp(
  String.raw`^https://matrix\.to/#/${MATRIX_ROOM_OR_ALIAS_PATTERN_SOURCE}$`,
  "u",
);

interface BaseSlashCommandParameterOptions {
  id: string;
  label: string;
  placeholder?: string;
  required?: boolean;
  variadic?: boolean;
  autocomplete?: SlashCommandParameterAutocomplete | null;
  initialText?: string;
}

abstract class BaseSlashCommandParameter implements SlashCommandParameter {
  readonly id: string;
  readonly label: string;
  readonly placeholder: string;
  readonly type: SlashCommandParameterType;
  readonly required: boolean;
  readonly variadic: boolean;
  readonly autocomplete: SlashCommandParameterAutocomplete | null;
  readonly initialText: string;

  protected constructor(
    type: SlashCommandParameterType,
    options: BaseSlashCommandParameterOptions,
  ) {
    this.id = options.id;
    this.label = options.label;
    this.placeholder = options.placeholder ?? options.label;
    this.type = type;
    this.required = options.required ?? false;
    this.variadic = options.variadic ?? false;
    this.autocomplete = options.autocomplete ?? null;
    this.initialText = options.initialText ?? "";
  }

  validate(value: string): SlashCommandParameterValidation {
    const trimmed = value.trim();

    if (!trimmed) {
      return this.required
        ? { state: "missing", message: `${this.label} is required.` }
        : { state: "valid", message: null };
    }

    return this.validatePresentValue(trimmed);
  }

  protected validatePresentValue(_value: string): SlashCommandParameterValidation {
    return { state: "valid", message: null };
  }
}

export class FreeTextSlashCommandParameter extends BaseSlashCommandParameter {
  constructor(options: BaseSlashCommandParameterOptions) {
    super("free-text", options);
  }
}

export class MatrixUserIdSlashCommandParameter extends BaseSlashCommandParameter {
  constructor(options: BaseSlashCommandParameterOptions) {
    super("mxid", {
      initialText: "@",
      autocomplete: "room-members",
      ...options,
    });
  }

  protected override validatePresentValue(value: string): SlashCommandParameterValidation {
    if (MATRIX_USER_ID_PATTERN.test(value)) return { state: "valid", message: null };
    return {
      state: "invalid",
      message: "Enter a Matrix user ID like @alice:example.org.",
    };
  }
}

export class MatrixRoomAddressSlashCommandParameter extends BaseSlashCommandParameter {
  constructor(options: BaseSlashCommandParameterOptions) {
    super("room-address", options);
  }

  protected override validatePresentValue(value: string): SlashCommandParameterValidation {
    if (MATRIX_ROOM_ADDRESS_PATTERN.test(value) || MATRIX_TO_ROOM_ADDRESS_PATTERN.test(value)) {
      return { state: "valid", message: null };
    }
    return {
      state: "invalid",
      message: "Enter a Matrix room or space address like !room:example.org or #room:example.org.",
    };
  }
}

export class NumberSlashCommandParameter extends BaseSlashCommandParameter {
  constructor(options: BaseSlashCommandParameterOptions) {
    super("number", options);
  }

  protected override validatePresentValue(value: string): SlashCommandParameterValidation {
    if (Number.isFinite(Number(value))) return { state: "valid", message: null };
    return {
      state: "invalid",
      message: `${this.label} must be a number.`,
    };
  }
}
