export interface ComposerEditorHandle {
    focus: (options?: FocusOptions) => void;
    selectRange: (start: number, end: number) => void;
}
