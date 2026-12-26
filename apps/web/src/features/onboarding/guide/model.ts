/**
 * The onboarding guide's model: pure functions over what the guide read and
 * what the person decided. No React, no network; the pages render it and the
 * tests pin it.
 *
 * The flow mirrors KaitoSec's onboarding guide: the guide reads sources (this
 * server, the picked repositories, the base domain's DNS), turns them into
 * findings with a source each, the person accepts or corrects every finding,
 * and launch applies the confirmed plan as one project.
 */
export * from "./derive";
export * from "./flow";
export * from "./launch-plan";
export * from "./state";
export * from "./status";
export type * from "./types";
