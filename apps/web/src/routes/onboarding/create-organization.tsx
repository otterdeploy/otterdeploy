import { createFileRoute, redirect } from "@tanstack/react-router";

// The old first-run wizard's address; links and bookmarks land in the guide.
export const Route = createFileRoute("/onboarding/create-organization")({
  beforeLoad: () => {
    throw redirect({ to: "/onboarding", replace: true });
  },
});
