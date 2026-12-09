import type { DesignLabDirectionDefinition } from '../../types'

import { FolioDesk, FolioReader, FolioWrite } from './views'

/** Folio, Round 4 finalist D1, ported from f8d9f62 (August design lab). */
export const folioDirection: DesignLabDirectionDefinition = {
  id: 'folio',
  metadata: {
    character: 'Porcelain, graphite, clear cobalt, and quiet chrome.',
    collection: 'Round 4 · Finalists',
    name: 'Folio',
    order: 'D1',
    ownerFit: 'The calmest option: important actions stay obvious while the interface recedes.',
    risk: 'Its restraint requires excellent typography and photography.',
    signature: 'A cobalt folio edge follows the story from desk to public reading.',
    thesis: 'A precision editorial atelier where every story behaves like a handled object.',
  },
  views: { desk: FolioDesk, reader: FolioReader, write: FolioWrite },
}
