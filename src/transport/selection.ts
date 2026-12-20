/** Choice between an incumbent active connection and a newly authenticated candidate. */
export type ConnectionChoice = 'incumbent' | 'candidate'

/**
 * Choose which authenticated connection to retain for one peer.
 *
 * When both endpoints dial each other at the same time, both sides eventually see
 * one connection initiated by each node. Retaining the connection initiated by the
 * lexicographically smaller node id makes both sides select the same socket.
 * An incumbent wins ties so duplicate connections from the same initiator do not
 * replace an already working connection.
 * @param incumbentInitiator - initiator node id of the live incumbent, if any.
 * @param candidateInitiator - initiator node id of the newly authenticated candidate.
 * @returns which connection the manager should keep active.
 */
export function chooseConnection(
  incumbentInitiator: string | undefined,
  candidateInitiator: string,
): ConnectionChoice {
  if (incumbentInitiator === undefined) return 'candidate'
  return candidateInitiator < incumbentInitiator ? 'candidate' : 'incumbent'
}
