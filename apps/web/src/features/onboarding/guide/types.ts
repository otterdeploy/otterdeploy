import type { InferRouterInputs, InferRouterOutputs } from "@orpc/server";
/** Router shapes the guide reads and sends. */
import type { AppRouter } from "@otterdeploy/api/routers/index";

type Outputs = InferRouterOutputs<AppRouter>;
export type LaunchPlan = InferRouterInputs<AppRouter>["onboarding"]["launch"];
export type InspectRepo = Outputs["git"]["inspectRepo"];
export type InspectEnv = Outputs["git"]["inspectEnv"];
