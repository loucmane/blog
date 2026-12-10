import type { DesignLabDirectionDefinition } from '../../types'

import { HaloDesk, HaloReader, HaloWrite } from './views'

/** Halo, Round 4 finalist D3, ported from the August design lab (f8d9f62). */
export const haloDirection: DesignLabDirectionDefinition = {
  id: 'halo',
  metadata: {
    character: 'Midnight indigo, mineral blue, pearl, and spectral lilac.',
    collection: 'Round 4 · Finalists',
    name: 'Halo',
    order: 'D3',
    ownerFit: 'The clearest sense of momentum and publication readiness.',
    risk: 'Its atmosphere requires disciplined accessibility and reduced motion.',
    signature: 'A luminous halo changes state as a story moves toward release.',
    thesis: 'A spatial publishing instrument that makes readiness and release timing ambient.',
  },
  views: { desk: HaloDesk, reader: HaloReader, write: HaloWrite },
}
