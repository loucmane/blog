import type { DesignLabDirectionDefinition } from '../../types'

import { CurrentWorkspaceWrite } from './views'

export const currentWorkspaceDirection: DesignLabDirectionDefinition = {
  id: 'current-workspace',
  metadata: {
    character: 'The workspace’s own theme: plain cards, clear labels, and the site’s colours.',
    collection: 'Control',
    name: 'Current workspace',
    order: 'C',
    ownerFit: 'Familiar and complete: every editing and publishing control is on one page.',
    risk: 'On a phone, the status and publishing controls come only after the whole story.',
    signature: 'Writing on the left; status, publishing, media and history on the right.',
    thesis: 'The owner editor exactly as it works today, kept as the baseline for comparison.',
  },
  views: { write: CurrentWorkspaceWrite },
}
