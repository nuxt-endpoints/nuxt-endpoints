let executions = 0

export function otherRoute() {
  executions++
  return { other: true }
}

export function executionCount() {
  return executions
}
