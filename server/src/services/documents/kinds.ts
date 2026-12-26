/**
 * What a document can be, in a fixed list, so that two invoices are always
 * the same kind whatever words the model or the document use. What the member
 * reads is the name below, in their language; a document of no kind here keeps
 * the words the model found for it.
 */
//                      en | fr | nl | de | es | it | pt
const NAMES = {
  invoice: "invoice|facture|factuur|Rechnung|factura|fattura|fatura",
  credit_note: "credit note|note de crédit|creditnota|Gutschrift|nota de crédito|nota di credito|nota de crédito",
  receipt: "receipt|ticket de caisse|kassabon|Kassenbon|recibo|scontrino|recibo",
  quote: "quote|devis|offerte|Angebot|presupuesto|preventivo|orçamento",
  order: "order|bon de commande|bestelbon|Bestellung|pedido|ordine|encomenda",
  payment_notice: "payment notice|avis de paiement|betalingsbericht|Zahlungsavis|aviso de pago|avviso di pagamento|aviso de pagamento",
  bank_statement: "bank statement|relevé bancaire|bankafschrift|Kontoauszug|extracto bancario|estratto conto|extrato bancário",
  payment_list: "list of payments|liste de paiements|betalingslijst|Zahlungsliste|lista de pagos|elenco pagamenti|lista de pagamentos",
  payslip: "payslip|fiche de paie|loonfiche|Gehaltsabrechnung|nómina|busta paga|recibo de vencimento",
  payroll_statement: "payroll statement|document de paie|loonstaat|Lohnunterlage|documento de nóminas|documento paghe|documento salarial",
  timesheet: "timesheet|feuille de présence|prestatiestaat|Stundenzettel|hoja de horas|foglio presenze|folha de presenças",
  accounting_report: "accounting report|état comptable|boekhoudkundig overzicht|Buchhaltungsbericht|informe contable|prospetto contabile|relatório contabilístico",
  tax: "tax document|document fiscal|belastingdocument|Steuerdokument|documento fiscal|documento fiscale|documento fiscal",
  insurance: "insurance document|document d'assurance|verzekeringsdocument|Versicherungsdokument|documento de seguro|documento assicurativo|documento de seguro",
  contract: "contract|contrat|contract|Vertrag|contrato|contratto|contrato",
  lease: "lease|bail|huurcontract|Mietvertrag|contrato de alquiler|contratto di locazione|contrato de arrendamento",
  company_deed: "company deed|acte de société|vennootschapsakte|Gesellschaftsurkunde|escritura de sociedad|atto societario|ato societário",
  letter: "letter|courrier|brief|Brief|carta|lettera|carta",
  email: "email|e-mail|e-mail|E-Mail|correo electrónico|e-mail|e-mail",
  certificate: "certificate|attestation|attest|Bescheinigung|certificado|certificato|certificado",
  identity: "identity document|pièce d'identité|identiteitsdocument|Ausweisdokument|documento de identidad|documento d'identità|documento de identificação",
  diploma: "diploma|diplôme|diploma|Zeugnis|diploma|diploma|diploma",
  cv: "CV|CV|cv|Lebenslauf|currículum|curriculum|currículo",
  medical: "medical document|document médical|medisch document|medizinisches Dokument|documento médico|documento medico|documento médico",
  manual: "manual|mode d'emploi|handleiding|Bedienungsanleitung|manual|manuale|manual",
  report: "report|rapport|verslag|Bericht|informe|relazione|relatório",
  photo: "photo|photo|foto|Foto|foto|foto|fotografia",
} as const;
export type Kind = keyof typeof NAMES;
export const KINDS = Object.keys(NAMES) as Kind[];
/** Those that accounts are made of. */
export const ACCOUNTING_KINDS: ReadonlySet<Kind> = new Set([
  "invoice", "credit_note", "receipt", "quote", "order", "payment_notice", "bank_statement", "payment_list",
  "payslip", "payroll_statement", "timesheet", "accounting_report", "tax",
]);
const LOCALES = ["en", "fr", "nl", "de", "es", "it", "pt"];

export const isKind = (v: unknown): v is Kind => typeof v === "string" && Object.hasOwn(NAMES, v);
export function kindName(k: Kind, locale: string): string {
  const names = NAMES[k].split("|");
  return names[Math.max(0, LOCALES.indexOf(locale))]!;
}
