import type { Page } from "./model";

import { DomainPage } from "./pages/domain";
import { EnvPage } from "./pages/env";
import { ProjectPage } from "./pages/project";
import { ReadingPage } from "./pages/reading";
import { ReposPage } from "./pages/repos";
import { ServicesPage } from "./pages/services";
import { SummaryPage } from "./pages/summary";
import { TeamPage } from "./pages/team";
import { WorkspacePage } from "./pages/workspace";

const PAGE_COMPONENT: Record<Page, () => React.JSX.Element> = {
  workspace: WorkspacePage,
  repos: ReposPage,
  domain: DomainPage,
  reading: ReadingPage,
  services: ServicesPage,
  env: EnvPage,
  project: ProjectPage,
  team: TeamPage,
  summary: SummaryPage,
};

export function GuidePage({ page }: { page: Page }) {
  const Component = PAGE_COMPONENT[page];
  return <Component />;
}
