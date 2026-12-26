/** The words of the bank screen (bankPage.ts), in the languages the household speaks. */
const en = {
  title: "Bank movements", summary: "Documents found: {n} of {m}", all: "All", matched: "Documented", proposed: "To confirm", missing: "Missing", none: "None expected", unpaid: "Unpaid invoices",
  search: "Search", nothing: "Nothing here.", account: "Account", card: "Credit card", paypal: "PayPal", pending: "not booked yet",
  gap: "The amounts differ by {x}.", amount_only: "Same amount and near dates, but nothing names the sender.", reference_used: "It bears the reference of an invoice another payment already settles.", no_statement: "The card statement it settles is not in the folder.",
  tax: "Taxes and social charges", loan: "Loan repayment", own: "Between your own accounts or people", wages: "Wages", settled: "Credit card, detailed line by line below", refund: "Refund or money back",
  due: "due {d}", unpaid_hint: "Invoices dated within these statements for which no payment was seen.", doubtful: "The lines of the card statement {d} do not make its total.", sources: "Read from",
};
type Texts = typeof en;
const ALL: Record<string, Texts> = {
  en,
  fr: {
    title: "Mouvements bancaires", summary: "Pièces trouvées : {n} sur {m}", all: "Tout", matched: "Avec pièce", proposed: "À confirmer", missing: "Manquant", none: "Sans pièce attendue", unpaid: "Factures sans paiement",
    search: "Rechercher", nothing: "Rien ici.", account: "Compte", card: "Carte de crédit", paypal: "PayPal", pending: "pas encore comptabilisé",
    gap: "Les montants diffèrent de {x}.", amount_only: "Même montant et dates proches, mais rien ne nomme l’émetteur.", reference_used: "Il porte la référence d’une facture qu’un autre paiement règle déjà.", no_statement: "Le relevé de carte qu’il règle n’est pas dans le dossier.",
    tax: "Impôts et cotisations", loan: "Remboursement de crédit", own: "Entre vos comptes ou vos proches", wages: "Salaire", settled: "Carte de crédit, détaillée ligne par ligne", refund: "Remboursement reçu",
    due: "échéance {d}", unpaid_hint: "Factures datées de la période de ces relevés dont aucun paiement n’a été vu.", doubtful: "Les lignes du relevé de carte {d} ne font pas son total.", sources: "Lu dans",
  },
  it: {
    title: "Movimenti bancari", summary: "Documenti trovati: {n} su {m}", all: "Tutto", matched: "Con documento", proposed: "Da confermare", missing: "Mancante", none: "Nessuno atteso", unpaid: "Fatture senza pagamento",
    search: "Cerca", nothing: "Niente qui.", account: "Conto", card: "Carta di credito", paypal: "PayPal", pending: "non ancora contabilizzato",
    gap: "Gli importi differiscono di {x}.", amount_only: "Stesso importo e date vicine, ma nulla indica il mittente.", reference_used: "Porta il riferimento di una fattura già saldata da un altro pagamento.", no_statement: "L’estratto della carta che salda non è nella cartella.",
    tax: "Imposte e contributi", loan: "Rimborso di un prestito", own: "Tra i tuoi conti o familiari", wages: "Stipendio", settled: "Carta di credito, dettagliata riga per riga", refund: "Rimborso ricevuto",
    due: "scadenza {d}", unpaid_hint: "Fatture datate nel periodo di questi estratti per cui non si è visto alcun pagamento.", doubtful: "Le righe dell’estratto della carta {d} non danno il suo totale.", sources: "Letto da",
  },
  de: {
    title: "Kontobewegungen", summary: "Belege gefunden: {n} von {m}", all: "Alle", matched: "Mit Beleg", proposed: "Zu bestätigen", missing: "Fehlt", none: "Keiner erwartet", unpaid: "Rechnungen ohne Zahlung",
    search: "Suchen", nothing: "Hier ist nichts.", account: "Konto", card: "Kreditkarte", paypal: "PayPal", pending: "noch nicht gebucht",
    gap: "Die Beträge weichen um {x} ab.", amount_only: "Gleicher Betrag und nahe Daten, aber nichts nennt den Aussteller.", reference_used: "Sie trägt die Referenz einer Rechnung, die eine andere Zahlung bereits begleicht.", no_statement: "Die beglichene Kartenabrechnung liegt nicht im Ordner.",
    tax: "Steuern und Abgaben", loan: "Kreditrückzahlung", own: "Zwischen eigenen Konten oder Angehörigen", wages: "Gehalt", settled: "Kreditkarte, Zeile für Zeile aufgeführt", refund: "Erhaltene Erstattung",
    due: "fällig {d}", unpaid_hint: "Rechnungen aus dem Zeitraum dieser Auszüge, für die keine Zahlung zu sehen ist.", doubtful: "Die Zeilen der Kartenabrechnung {d} ergeben nicht ihre Summe.", sources: "Gelesen aus",
  },
  es: {
    title: "Movimientos bancarios", summary: "Documentos encontrados: {n} de {m}", all: "Todo", matched: "Con documento", proposed: "Por confirmar", missing: "Falta", none: "Ninguno esperado", unpaid: "Facturas sin pago",
    search: "Buscar", nothing: "Nada aquí.", account: "Cuenta", card: "Tarjeta de crédito", paypal: "PayPal", pending: "aún no contabilizado",
    gap: "Los importes difieren en {x}.", amount_only: "Mismo importe y fechas próximas, pero nada nombra al emisor.", reference_used: "Lleva la referencia de una factura que otro pago ya salda.", no_statement: "El extracto de la tarjeta que salda no está en la carpeta.",
    tax: "Impuestos y cotizaciones", loan: "Devolución de préstamo", own: "Entre sus cuentas o allegados", wages: "Salario", settled: "Tarjeta de crédito, detallada línea por línea", refund: "Reembolso recibido",
    due: "vence {d}", unpaid_hint: "Facturas fechadas en el periodo de estos extractos cuyo pago no se ha visto.", doubtful: "Las líneas del extracto de la tarjeta {d} no suman su total.", sources: "Leído en",
  },
  pt: {
    title: "Movimentos bancários", summary: "Documentos encontrados: {n} de {m}", all: "Tudo", matched: "Com documento", proposed: "A confirmar", missing: "Em falta", none: "Nenhum esperado", unpaid: "Faturas sem pagamento",
    search: "Procurar", nothing: "Nada aqui.", account: "Conta", card: "Cartão de crédito", paypal: "PayPal", pending: "ainda não contabilizado",
    gap: "Os montantes diferem em {x}.", amount_only: "Mesmo montante e datas próximas, mas nada indica o emissor.", reference_used: "Tem a referência de uma fatura que outro pagamento já liquida.", no_statement: "O extrato do cartão que liquida não está na pasta.",
    tax: "Impostos e contribuições", loan: "Reembolso de crédito", own: "Entre as suas contas ou familiares", wages: "Salário", settled: "Cartão de crédito, detalhado linha a linha", refund: "Reembolso recebido",
    due: "vence {d}", unpaid_hint: "Faturas datadas do período destes extratos sem pagamento visto.", doubtful: "As linhas do extrato do cartão {d} não dão o seu total.", sources: "Lido em",
  },
  nl: {
    title: "Bankverrichtingen", summary: "Stukken gevonden: {n} van {m}", all: "Alles", matched: "Met stuk", proposed: "Te bevestigen", missing: "Ontbreekt", none: "Geen verwacht", unpaid: "Facturen zonder betaling",
    search: "Zoeken", nothing: "Niets hier.", account: "Rekening", card: "Kredietkaart", paypal: "PayPal", pending: "nog niet geboekt",
    gap: "De bedragen verschillen {x}.", amount_only: "Zelfde bedrag en nabije data, maar niets noemt de afzender.", reference_used: "Ze draagt de referentie van een factuur die een andere betaling al vereffent.", no_statement: "Het kaartafschrift dat ze vereffent zit niet in de map.",
    tax: "Belastingen en bijdragen", loan: "Terugbetaling van krediet", own: "Tussen uw eigen rekeningen of naasten", wages: "Loon", settled: "Kredietkaart, regel per regel uitgewerkt", refund: "Ontvangen terugbetaling",
    due: "vervalt {d}", unpaid_hint: "Facturen uit de periode van deze afschriften waarvoor geen betaling is gezien.", doubtful: "De regels van het kaartafschrift {d} geven niet het totaal.", sources: "Gelezen uit",
  },
};
export const bankTexts = (locale: string): Texts => ALL[locale.slice(0, 2)] ?? en;
