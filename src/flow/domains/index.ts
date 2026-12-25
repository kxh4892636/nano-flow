export {
  applyDomainPlan,
  commitDomainDoc,
  commitDomainScaffold,
  planDomainDoc,
  planDomainScaffold,
  type DomainCommitResult,
  type DomainDocOptions,
  type DomainDocPlan,
  type DomainScaffoldOptions,
  type DomainScaffoldPlan,
  type PlannedWrite,
} from "./create";
export {
  domainSkillDir,
  domainSkillName,
  domainSkillRelativeDir,
  domainSkillSlug,
  domainsRoot,
  isDomainSlug,
} from "./paths";
export {
  listDomains,
  readContextMeta,
  readDomain,
  type DomainContextMeta,
  type DomainDetail,
  type DomainEntry,
  type DomainRelation,
  type DomainSummary,
} from "./read";
export {
  renderContext,
  renderDomainDoc,
  renderDomainSkill,
  type DomainContextInput,
  type DomainDocType,
  type DomainSkillInput,
} from "./templates";
