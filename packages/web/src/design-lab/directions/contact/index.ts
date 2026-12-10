import type { DesignLabDirectionDefinition } from '../../types'

import { ContactDesk, ContactReader, ContactWrite } from './views'

/** Contact, Round 4 finalist D2, ported from the August design lab (f8d9f62). */
export const contactDirection: DesignLabDirectionDefinition = {
  id: 'contact',
  metadata: {
    character: 'Cool aluminium, milk glass, oxblood, and powder rose.',
    collection: 'Round 4 · Finalists',
    name: 'Contact',
    order: 'D2',
    ownerFit: 'Best when photography drives the magazine and image decisions stay visible.',
    risk: 'Its expressive production language needs strong simplicity guardrails.',
    signature: 'A contact sheet shows the story as a sequence of images.',
    thesis: 'An image-led production room informed by fashion lookbooks and art direction tables.',
  },
  views: { desk: ContactDesk, reader: ContactReader, write: ContactWrite },
}
