// What stands around Maurice's word on the themes (services/themeTelling.ts):
// a title, where the letter comes from, and how often one may come. Fixed
// text, not the model's: a message nobody asked for has to say at once what it
// is. The first one a member receives also says what a theme is.

export type Source = "conversation" | "mail" | "reading";

interface Words {
  title: string;
  link: string;
  and: string;
  sources: Record<Source, string>;
  /** `s` is the list of what was really read. */
  first: (s: string) => string;
  next: (s: string) => string;
  foot: string;
}

const WORDS: Record<string, Words> = {
  fr: {
    title: "Tes thèmes ont bougé",
    link: "Voir comment tes thèmes ont évolué",
    and: "et",
    sources: { conversation: "tes conversations", mail: "ton courrier", reading: "tes lectures" },
    first: (s) => `C’est la première fois que je t’écris à ce sujet. Je regroupe ${s} par sujets, que j’appelle tes thèmes, et de temps en temps je regarde comment ils évoluent. Tu les retrouves quand tu veux dans l’app, sous Thèmes, onglet Évolution. Voici ce que je vois.`,
    next: (s) => `De temps en temps, je regarde comment évoluent les sujets que je trouve dans ${s}. Voici ce que je vois cette fois.`,
    foot: "Je t’écris seulement quand quelque chose a changé, au plus tous les quinze jours.",
  },
  en: {
    title: "Your themes have moved",
    link: "See how your themes evolved",
    and: "and",
    sources: { conversation: "your conversations", mail: "your mail", reading: "your reading" },
    first: (s) => `This is the first time I write to you about this. I group ${s} by subject, which I call your themes, and from time to time I look at how they evolve. You can find them whenever you like in the app, under Themes, in the Evolution tab. Here is what I see.`,
    next: (s) => `From time to time, I look at how the subjects I find in ${s} evolve. Here is what I see this time.`,
    foot: "I only write when something has changed, at most once every fifteen days.",
  },
  de: {
    title: "Deine Themen haben sich bewegt",
    link: "Sehen, wie sich deine Themen entwickelt haben",
    and: "und",
    sources: { conversation: "deine Gespräche", mail: "deine E-Mails", reading: "deine Lektüre" },
    first: (s) => `Ich schreibe dir zum ersten Mal darüber. Ich ordne ${s} nach Themen, und von Zeit zu Zeit sehe ich mir an, wie sie sich entwickeln. Du findest sie jederzeit in der App unter Themen, im Tab Entwicklung. Das sehe ich.`,
    next: (s) => `Von Zeit zu Zeit sehe ich ${s} durch und schaue, wie sich die Themen darin entwickeln. Das sehe ich diesmal.`,
    foot: "Ich schreibe dir nur, wenn sich etwas verändert hat, höchstens alle fünfzehn Tage.",
  },
  es: {
    title: "Tus temas se han movido",
    link: "Ver cómo han evolucionado tus temas",
    and: "y",
    sources: { conversation: "tus conversaciones", mail: "tu correo", reading: "tus lecturas" },
    first: (s) => `Es la primera vez que te escribo sobre esto. Agrupo ${s} por asuntos, que llamo tus temas, y de vez en cuando miro cómo evolucionan. Los encuentras cuando quieras en la app, en Temas, pestaña Evolución. Esto es lo que veo.`,
    next: (s) => `De vez en cuando miro cómo evolucionan los asuntos que encuentro en ${s}. Esto es lo que veo esta vez.`,
    foot: "Solo te escribo cuando algo ha cambiado, como máximo cada quince días.",
  },
  it: {
    title: "I tuoi temi si sono mossi",
    link: "Vedere come si sono evoluti i tuoi temi",
    and: "e",
    sources: { conversation: "le tue conversazioni", mail: "la tua posta", reading: "le tue letture" },
    first: (s) => `È la prima volta che ti scrivo di questo. Raggruppo ${s} per argomenti, che chiamo i tuoi temi, e ogni tanto guardo come evolvono. Li ritrovi quando vuoi nell’app, sotto Temi, scheda Evoluzione. Ecco che cosa vedo.`,
    next: (s) => `Ogni tanto rileggo ${s} e guardo come evolvono gli argomenti che ci trovo. Ecco che cosa vedo questa volta.`,
    foot: "Ti scrivo solo quando qualcosa è cambiato, al massimo ogni quindici giorni.",
  },
  nl: {
    title: "Je thema’s zijn in beweging",
    link: "Bekijken hoe je thema’s zich ontwikkelden",
    and: "en",
    sources: { conversation: "je gesprekken", mail: "je mail", reading: "wat je leest" },
    first: (s) => `Dit is de eerste keer dat ik je hierover schrijf. Ik groepeer ${s} per onderwerp, die ik je thema’s noem, en af en toe kijk ik hoe ze zich ontwikkelen. Je vindt ze wanneer je wilt in de app, onder Thema’s, tabblad Verloop. Dit is wat ik zie.`,
    next: (s) => `Af en toe kijk ik hoe de onderwerpen die ik vind in ${s} zich ontwikkelen. Dit is wat ik deze keer zie.`,
    foot: "Ik schrijf je alleen als er iets veranderd is, hoogstens om de vijftien dagen.",
  },
  pt: {
    title: "Os teus temas mexeram-se",
    link: "Ver como os teus temas evoluíram",
    and: "e",
    sources: { conversation: "as tuas conversas", mail: "o teu correio", reading: "as tuas leituras" },
    first: (s) => `É a primeira vez que te escrevo sobre isto. Agrupo ${s} por assuntos, a que chamo os teus temas, e de vez em quando vejo como evoluem. Encontra-los quando quiseres na app, em Temas, separador Evolução. Eis o que vejo.`,
    next: (s) => `De vez em quando releio ${s} e vejo como evoluem os assuntos que lá encontro. Eis o que vejo desta vez.`,
    foot: "Só te escrevo quando algo mudou, no máximo de quinze em quinze dias.",
  },
};

export function letter(locale: string, text: string, counts: { conversation: number; mail: number; article: number; book: number }, first: boolean): { title: string; text: string } {
  const w = WORDS[locale] ?? WORDS.en!;
  const read = ([["conversation", counts.conversation], ["mail", counts.mail], ["reading", counts.article + counts.book]] as Array<[Source, number]>)
    .filter(([, n]) => n > 0).map(([s]) => w.sources[s]);
  const list = read.length > 1 ? `${read.slice(0, -1).join(", ")} ${w.and} ${read.at(-1)}` : read[0] ?? w.sources.conversation;
  return {
    title: w.title,
    text: [`## ${w.title}`, `*${(first ? w.first : w.next)(list)}*`, text, `[${w.link}](maurice://themes)`, `*${w.foot}*`].join("\n\n"),
  };
}
