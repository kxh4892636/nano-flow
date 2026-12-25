import type { Issue } from "./rules";
import { runCheck, type CheckReport } from "./validate";

export interface CheckOptions {
  plan?: string;
  domain?: string;
  fix?: boolean;
}
export interface CheckResult {
  errors: string[];
  warnings: string[];
  changed: string[];
}
const formatIssue = (issue: Issue): string => `${issue.path}: [${issue.rule}] ${issue.message}`;
const toResult = (report: CheckReport): CheckResult => ({
  errors: report.errors.map(formatIssue),
  warnings: report.warnings.map(formatIssue),
  changed: report.changed,
});
const baseOptions = (options: CheckOptions): { plan?: string; domain?: string } => ({
  ...(options.plan === undefined ? {} : { plan: options.plan }),
  ...(options.domain === undefined ? {} : { domain: options.domain }),
});
export const checkWorkspace = (root: string, options: CheckOptions = {}): CheckResult =>
  toResult(
    runCheck(root, {
      ...baseOptions(options),
      mode: options.fix ? "apply" : "read",
    }),
  );
export const previewCheckWorkspace = (root: string, options: CheckOptions = {}): CheckResult =>
  toResult(runCheck(root, { ...baseOptions(options), mode: "dry", creating: true }));
export { clearDocCache, runCheck } from "./validate";
export type { CheckMode, CheckReport } from "./validate";
export { GENERATED_MARKER } from "./render";
