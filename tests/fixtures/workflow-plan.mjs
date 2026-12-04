export const qaWorkflow = {
  name: 'Validate a product change',
  trigger: 'A change is ready for QA',
  steps: ['Read the acceptance criteria', 'Run the relevant QA checks', 'Repair ordinary defects in Conductor and retest', 'Report evidence and gaps to the project owner'],
  output: 'QA report delivered to the project owner in this chat',
  graph: {
    nodes: [
      { id: 'start', kind: 'trigger', label: 'A change is ready for QA' },
      { id: 'source', kind: 'source', label: 'Swarm app + acceptance criteria', detail: 'Read the agreed behavior and use the approved test account. An unavailable connection is a blocker, not a passed check.' },
      { id: 'check', kind: 'action', label: 'Run the relevant QA checks', detail: 'Inspect the requested behavior in the approved test account. Record evidence, failures and any areas that could not be tested.' },
      { id: 'decision', kind: 'decision', label: 'Do all checks pass?', detail: 'Compare observed behavior with the acceptance criteria. Keep blocked or untested areas explicit.' },
      { id: 'report', kind: 'output', label: 'QA report → project owner', detail: 'Return a report in this chat with evidence, repair status and coverage gaps.' },
      { id: 'repair', kind: 'action', label: 'Repair in Conductor, then retest', detail: 'Apply an ordinary repair in the authorized development workspace. Retest before claiming success; production releases require approval.' },
    ],
    edges: [
      { from: 'start', to: 'check' }, { from: 'source', to: 'check' },
      { from: 'check', to: 'decision' }, { from: 'decision', to: 'report', label: 'Pass' },
      { from: 'decision', to: 'repair', label: 'Needs repair' }, { from: 'repair', to: 'check', label: 'Retest' },
    ],
  },
};
