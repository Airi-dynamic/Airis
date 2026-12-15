export interface PortalDocument {
  id: string;
  title: string;
  url: string;
}

export interface PortalSystem {
  collection: string;
  title: string;
  entryId: string;
  entryUrl: string;
  documents: PortalDocument[];
}

export interface PortalManifest {
  schema: 1;
  version: string;
  intro?: PortalDocument;
  systems: PortalSystem[];
}
