import type { InferRouterOutputs } from "@orpc/server";
/**
 * The guide's live state: where the person is, what they decided, and what
 * that derives. Progress is saved to the server as it changes so a reload or
 * another device resumes on the same page with the same answers. Secret
 * values are the one exception: they stay in this browser tab until launch.
 */
import type { AppRouter } from "@otterdeploy/api/routers/index";

import { createContext, useContext, useMemo, useRef, useState, type ReactNode } from "react";

import { Temporal } from "@otterdeploy/shared/temporal";
import { useQuery } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import { Result } from "better-result";

import { orpc } from "@/shared/server/orpc";

import {
  laterEnvRows,
  nextPage,
  openEnvRows,
  openServiceRows,
  previousPage,
  projectSlugOf,
  proposeDatabases,
  proposeEnv,
  proposeServices,
  serviceRows,
  defaultProjectName,
  type EnvRow,
  type GuideState,
  type Page,
  type ProposedService,
  type ServiceRow,
} from "./model";
import { readRepo, type RepoReadStatus } from "./read";

type Outputs = InferRouterOutputs<AppRouter>;
export type DnsView = Outputs["organization"]["checkBaseDomainDns"];
export type ServerRow = Outputs["server"]["list"][number];

export interface GuideOrg {
  id: string;
  slug: string;
  name: string;
}

export interface LaunchOutcome {
  projectSlug: string;
  invites: { email: string; link: string; failed: string | null }[];
}

interface Derived {
  services: ProposedService[];
  serviceRows: ServiceRow[];
  envRows: EnvRow[];
  databases: { name: string; engine: "postgres" | "redis" }[];
  openServices: number;
  openEnv: number;
  laterEnv: EnvRow[];
  projectName: string;
  projectSlug: string;
  /** What a new service's address ends in, e.g. "northwind.dev" or
   *  "203.0.113.10.sslip.io"; null until the DNS view is read. */
  publishSuffix: string | null;
}

interface GuideValue {
  page: Page;
  go: (page: Page) => void;
  next: () => void;
  back: (() => void) | null;
  state: GuideState;
  update: (change: (state: GuideState) => GuideState) => void;
  org: GuideOrg | null;
  setOrg: (org: GuideOrg) => void;
  secrets: Record<string, string>;
  setSecret: (rowId: string, value: string | null) => void;
  derived: Derived;
  dns: DnsView | null;
  /** The DNS check is running (it can take a while when nothing resolves). */
  dnsChecking: boolean;
  servers: ServerRow[];
  reading: boolean;
  readStatus: Record<string, RepoReadStatus>;
  /** Read every picked repository into findings; resolves when all are done. */
  startReading: () => Promise<void>;
  launched: LaunchOutcome | null;
  setLaunched: (outcome: LaunchOutcome) => void;
  user: { name: string; email: string };
}

const GuideContext = createContext<GuideValue | null>(null);

export function useGuide(): GuideValue {
  const value = useContext(GuideContext);
  if (!value) throw new Error("useGuide outside <GuideProvider>");
  return value;
}

function publishSuffixOf(dns: DnsView | null): string | null {
  if (!dns) return null;
  const { publishing } = dns;
  if (publishing.onServerIp) {
    return dns.serverIp ? `${dns.serverIp}.${publishing.suffix}` : null;
  }
  return publishing.suffix;
}

export function GuideProvider(props: {
  page: Page;
  initialState: GuideState;
  org: GuideOrg | null;
  launched: LaunchOutcome | null;
  user: { name: string; email: string };
  children: ReactNode;
}) {
  const navigate = useNavigate();
  const [state, setState] = useState(props.initialState);
  const [org, setOrg] = useState(props.org);
  const [secrets, setSecrets] = useState<Record<string, string>>({});
  const [reading, setReading] = useState(false);
  const [readStatus, setReadStatus] = useState<Record<string, RepoReadStatus>>({});
  const [launched, setLaunched] = useState(props.launched);
  const page = props.page;

  const stateRef = useRef(state);
  const saveTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  const persist = (nextState: GuideState, nextPageId: Page) => {
    if (!org || launched) return;
    if (saveTimer.current) clearTimeout(saveTimer.current);
    saveTimer.current = setTimeout(() => {
      // A failed save only costs resume on another device; the guide keeps
      // working from this tab's state and the next change retries.
      void Result.tryPromise(() =>
        orpc.onboarding.save.call({ page: nextPageId, state: nextState }),
      );
    }, 300);
  };

  const dnsQuery = useQuery({
    ...orpc.organization.checkBaseDomainDns.queryOptions({
      input: { organizationId: org?.id ?? "" },
    }),
    enabled: org !== null,
    staleTime: 30_000,
    meta: { suppressErrorToast: true },
  });
  const serversQuery = useQuery({
    ...orpc.server.list.queryOptions({ input: {} }),
    enabled: org !== null,
    staleTime: 60_000,
    meta: { suppressErrorToast: true },
  });
  const dns = dnsQuery.data ?? null;

  const derived = useMemo<Derived>(() => {
    const services = proposeServices(state);
    const rows = serviceRows(state, services);
    const projectName = defaultProjectName(state);
    const projectSlug = projectSlugOf(projectName);
    const publishSuffix = publishSuffixOf(dns);
    const envRows = proposeEnv(
      services.filter((s) => !state.dropped.includes(s.id)),
      { projectSlug, publishSuffix },
    );
    return {
      services,
      serviceRows: rows,
      envRows,
      databases: proposeDatabases(envRows, state),
      openServices: openServiceRows(state, rows),
      openEnv: openEnvRows(state, envRows, secrets),
      laterEnv: laterEnvRows(state, envRows),
      projectName,
      projectSlug,
      publishSuffix,
    };
  }, [state, dns, secrets]);

  const startReading = async () => {
    if (reading) return;
    const repoIds = stateRef.current.repoIds;
    setReading(true);
    setReadStatus(Object.fromEntries(repoIds.map((id) => [id, "reading" as const])));
    const findings = await Promise.all(
      repoIds.map(async (id) => {
        const finding = await readRepo(id);
        setReadStatus((current) => ({ ...current, [id]: finding.error ? "failed" : "read" }));
        return finding;
      }),
    );
    const nextState: GuideState = {
      ...stateRef.current,
      findings: Object.fromEntries(findings.map((f) => [f.id, f])),
      readAt: Temporal.Now.instant().toString(),
      // A fresh read invalidates answers about the old findings.
      decisions: {},
      fixes: {},
      envValues: {},
      dropped: [],
    };
    stateRef.current = nextState;
    setState(nextState);
    setReading(false);
    persist(nextState, "services");
  };

  const navigateTo = (target: Page) => {
    persist(stateRef.current, target);
    if (
      target === "reading" &&
      stateRef.current.readAt === null &&
      stateRef.current.repoIds.length > 0
    ) {
      void startReading();
    }
    void navigate({ to: "/onboarding", search: { page: target } });
  };

  const value: GuideValue = {
    page,
    state,
    org,
    setOrg,
    secrets,
    derived,
    dns,
    dnsChecking: dnsQuery.isFetching,
    servers: serversQuery.data ?? [],
    reading,
    readStatus,
    startReading,
    launched,
    setLaunched,
    user: props.user,
    go: navigateTo,
    next: () => navigateTo(nextPage(page, stateRef.current)),
    back: (() => {
      const prev = previousPage(page, state);
      if (!prev) return null;
      return () => {
        persist(stateRef.current, prev);
        void navigate({ to: "/onboarding", search: { page: prev } });
      };
    })(),
    update: (change) => {
      const nextState = change(stateRef.current);
      stateRef.current = nextState;
      setState(nextState);
      persist(nextState, page);
    },
    setSecret: (rowId, secret) =>
      setSecrets((current) => {
        const copy = { ...current };
        if (secret === null) delete copy[rowId];
        else copy[rowId] = secret;
        return copy;
      }),
  };

  return <GuideContext.Provider value={value}>{props.children}</GuideContext.Provider>;
}
