export const SHIPMENT_DOCUMENT_TYPES = [
  'RFI',
  'CN_DN',
  'COVER_NOTE',
  'POLICY',
  'INVOICE',
  'OTHER',
] as const;

export type ShipmentDocumentTypeValue =
  (typeof SHIPMENT_DOCUMENT_TYPES)[number];

/**
 * Documents a shipment needs before it can be completed. Each entry is one
 * requirement and any type listed in it satisfies it, so the cover note and
 * the policy are interchangeable.
 */
export const REQUIRED_DOCUMENT_GROUPS: ShipmentDocumentTypeValue[][] = [
  ['RFI'],
  ['CN_DN'],
  ['COVER_NOTE', 'POLICY'],
];

export const SHIPMENT_STATUSES = ['SHIPPED', 'DELIVERED', 'COMPLETED'] as const;

export type ShipmentChecklistItem = {
  documentType: ShipmentDocumentTypeValue;
  /** True when this type counts toward a requirement. */
  required: boolean;
  /** True when a non-deleted document of this exact type exists. */
  uploaded: boolean;
  /** Other types that satisfy the same requirement. */
  alternatives: ShipmentDocumentTypeValue[];
  /** True when the requirement of this row is met (always true when optional). */
  satisfied: boolean;
};

/** Builds the document checklist from the types of the uploaded documents. */
export function buildShipmentChecklist(documentTypes: (string | null)[]): {
  checklist: ShipmentChecklistItem[];
  missing: string[];
} {
  // Older rows hold free text, so compare case-insensitively.
  const uploaded = new Set(
    documentTypes.filter(Boolean).map((type) => type!.trim().toUpperCase()),
  );
  const isMet = (group: ShipmentDocumentTypeValue[]) =>
    group.some((type) => uploaded.has(type));

  const checklist = SHIPMENT_DOCUMENT_TYPES.map((documentType) => {
    const group = REQUIRED_DOCUMENT_GROUPS.find((g) =>
      g.includes(documentType),
    );
    return {
      documentType,
      required: Boolean(group),
      uploaded: uploaded.has(documentType),
      alternatives: group ? group.filter((type) => type !== documentType) : [],
      satisfied: group ? isMet(group) : true,
    };
  });

  const missing = REQUIRED_DOCUMENT_GROUPS.filter((g) => !isMet(g)).map((g) =>
    g.join(' or '),
  );

  return { checklist, missing };
}
