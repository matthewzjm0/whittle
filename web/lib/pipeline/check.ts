import { LIMITS, PipelineError } from "./limits";

/** Operators a Check block can test the incoming value (or a stored variable) with. */
export const CHECK_OPERATORS = [
  "contains", "not-contains", "equals", "regex", "non-empty",
  "length-gt", "length-lt", "number-gt", "number-lt",
  "var-equal", "var-gt", "var-lt",
] as const;

export type CheckOperator = (typeof CHECK_OPERATORS)[number];

// Fixed-width patterns avoid catastrophic backtracking in JavaScript's regex engine.
function safePattern(pattern: string): boolean {
  if (pattern.length > 256) return false;
  let inClass = false;
  for (let i = 0; i < pattern.length; i++) {
    const char = pattern[i];
    if (char === "\\") {
      const next = pattern[++i];
      if (!next || /[1-9k]/.test(next)) return false;
    } else if (char === "[" && !inClass) inClass = true;
    else if (char === "]" && inClass) inClass = false;
    else if (!inClass && /[()*+?{}|]/.test(char)) return false;
  }
  return !inClass;
}

export function isCheckOperator(value: unknown): value is CheckOperator {
  return typeof value === "string" && (CHECK_OPERATORS as readonly string[]).includes(value);
}

export const CHECK_OPERATOR_LABELS: Record<CheckOperator, string> = {
  "contains": "Contains",
  "not-contains": "Does not contain",
  "equals": "Equals",
  "regex": "Matches regex",
  "non-empty": "Is non-empty",
  "length-gt": "Longer than (characters)",
  "length-lt": "Shorter than (characters)",
  "number-gt": "Number is greater than",
  "number-lt": "Number is less than",
  "var-equal": "Variable equals",
  "var-gt": "Variable is greater than",
  "var-lt": "Variable is less than",
};

/** Which label the target field should show for each operator. */
export function checkTargetLabel(operator: CheckOperator): string {
  if (operator === "regex") return "Pattern";
  if (operator === "var-equal" || operator === "var-gt" || operator === "var-lt") return "Variable name";
  if (operator === "length-gt" || operator === "length-lt") return "Character limit";
  if (operator === "number-gt" || operator === "number-lt") return "Number";
  return "Literal text";
}

/**
 * Deterministic pass/fail against the previous block's output. For var-* operators the target is
 * a variable name compared against that output. Numeric comparisons fail when either side is not
 * a finite number; regex never uses flags.
 */
export function evaluateCheck(operator: CheckOperator, target: string | undefined, value: string, variables: ReadonlyMap<string, string>): boolean {
  const targetText = target ?? "";
  switch (operator) {
    case "contains": return value.includes(targetText);
    case "not-contains": return !value.includes(targetText);
    case "equals": return value === targetText;
    case "regex":
      if (!safePattern(targetText)) throw new PipelineError("graph");
      try { return new RegExp(targetText).test(value); }
      catch { throw new PipelineError("graph"); }
    case "non-empty": return value.trim().length > 0;
    case "length-gt": return compareNumbers(String(value.length), targetText) > 0;
    case "length-lt": return compareNumbers(String(value.length), targetText) < 0;
    case "number-gt": return compareNumbers(value, targetText) > 0;
    case "number-lt": return compareNumbers(value, targetText) < 0;
    case "var-equal": return (variables.get(targetText) ?? "") === value;
    case "var-gt": return compareNumbers(variables.get(targetText) ?? "", value) > 0;
    case "var-lt": return compareNumbers(variables.get(targetText) ?? "", value) < 0;
  }
}

/**
 * Config-time problems for one Check block, reported as the validation message; null when valid.
 * Mirrors the rules the runner relies on: a compilable regex, a numeric target for numeric
 * operators, and a variable name for variable operators.
 */
export function checkInputProblems(operator: unknown, target: string | undefined): string | null {
  if (!isCheckOperator(operator)) return "Reachable Check needs a valid operator.";
  if (operator === "var-equal" || operator === "var-gt" || operator === "var-lt") {
    if (target === undefined || !/^[A-Za-z_][A-Za-z0-9_]{0,63}$/.test(target)) {
      return "Reachable Check with a variable operator needs a variable name as its target.";
    }
    return null;
  }
  if (operator === "non-empty") return null;
  if (target === undefined) return "Reachable Check needs a target value for its operator.";
  if (target.length > LIMITS.checkTargetChars) return "The Check target is too long.";
  if (operator === "regex") {
    if (!safePattern(target)) return "Check regex supports fixed-width patterns only (no groups, repetition, alternation, or backreferences; maximum 256 characters).";
    try { new RegExp(target); }
    catch { return "The Check pattern is not a valid regular expression."; }
    return null;
  }
  if (operator !== "contains" && operator !== "not-contains" && operator !== "equals"
    && (target.trim() === "" || !Number.isFinite(Number(target)))) {
    return "The Check operator needs a finite number as its target.";
  }
  return null;
}

// A non-finite side always fails the comparison instead of comparing NaN.
function compareNumbers(left: string, right: string): number {
  const a = left.trim() === "" ? Number.NaN : Number(left);
  const b = right.trim() === "" ? Number.NaN : Number(right);
  if (!Number.isFinite(a) || !Number.isFinite(b)) return Number.NaN;
  return a < b ? -1 : a > b ? 1 : 0;
}
