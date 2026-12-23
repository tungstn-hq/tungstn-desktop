import { Fragment } from "react";
import { highlightFuzzyText, type FuzzyHighlightPart } from "@/shared/fuzzy-filter";

export interface FuzzyHighlightPartsProps {
  parts: readonly FuzzyHighlightPart[];
}

export function FuzzyHighlightParts({ parts }: FuzzyHighlightPartsProps) {
  return parts.map((part, index) =>
    part.matched ? (
      <mark
        key={`${index}:${part.text}`}
        data-slot="fuzzy-highlight"
        className="rounded bg-primary text-primary-foreground"
      >
        {part.text}
      </mark>
    ) : (
      <Fragment key={`${index}:${part.text}`}>{part.text}</Fragment>
    ));
}

export interface FuzzyHighlightedTextProps {
  text: string;
  query: string;
}

export function FuzzyHighlightedText({ text, query }: FuzzyHighlightedTextProps) {
  return <FuzzyHighlightParts parts={highlightFuzzyText(text, query)} />;
}
