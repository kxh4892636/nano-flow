import {
  GENERATED_MARKER,
  renderNotesIndex as renderNotesIndexTable,
  renderTracked,
} from "../documents/render";
import { nameProblem, PLAN_NAME, yamlEscape } from "../documents/rules";

const DEFAULT_NEXT_STEP = "读取 spec 与 notes_index，确认第一项可推进工作";

export const planTitleOf = (planName: string): string => {
  const matched = PLAN_NAME.exec(planName)?.[2]?.trim();
  return matched === undefined || matched === "" ? planName : matched;
};

export const validatePlanName = (name: string): void => {
  if (nameProblem("plan", name) !== null)
    throw new Error(`Plan name 必须是 YYYY-MM-DD-中文工作名: ${name}`);
};

export const validateNoteName = (name: string): void => {
  const issue = nameProblem("numbered", name);
  if (issue !== null) throw new Error(`note name 不合法: ${issue}`);
};

export const renderNotesIndex = (): string => `${renderNotesIndexTable([])}\n`;

export interface PlanSpecInput {
  readonly id: string;
  readonly title: string;
  readonly description: string;
}

export const renderPlanSpec = (input: PlanSpecInput): string =>
  [
    "---",
    `id: ${input.id}`,
    `name: "${yamlEscape(input.title)}"`,
    `description: "${yamlEscape(input.description)}"`,
    "status: pending",
    "---",
    "",
    `# ${input.title}`,
    "",
    "{根据工作内容, 自由发挥的正文}",
    "",
    "## 追踪 Note",
    "",
    renderTracked([]),
    "",
  ].join("\n");

export interface NoteTemplateInput {
  readonly name: string;
  readonly description: string;
}

export const renderNote = (input: NoteTemplateInput): string =>
  [
    "---",
    `name: "${yamlEscape(input.name)}"`,
    `description: "${yamlEscape(input.description)}"`,
    "status: pending",
    "reason:",
    "related_noted: []",
    `next_step: "${yamlEscape(DEFAULT_NEXT_STEP)}"`,
    "---",
    "",
    `# ${input.name}`,
    "",
    "{根据工作内容, 自由发挥的正文}",
    "",
  ].join("\n");

export const defaultPlanDescription = (title: string): string => `${title} 的规格与进度。`;
export const defaultNoteDescription = (): string => "待补。";

export const generatedMarker = GENERATED_MARKER;
