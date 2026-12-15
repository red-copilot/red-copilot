export interface CapabilityFacts {
  docker?: boolean;
  runsc?: boolean;
  bwrap?: boolean;
}

export function capabilities(facts: CapabilityFacts): {
  docker: boolean;
  gvisor_runsc: boolean;
  pi: boolean;
  bwrap: boolean;
} {
  return {
    docker: Boolean(facts.docker),
    gvisor_runsc: Boolean(facts.runsc),
    pi: Boolean(facts.docker),
    bwrap: Boolean(facts.bwrap),
  };
}
