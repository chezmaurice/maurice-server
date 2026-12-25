#!/usr/bin/env python3
"""The common map behind the themes' "Evolution" view: some 145 everyday
subjects, the same for everyone, laid out by how close an embedding model
finds them. Computed once per embedding model and shipped
(src/theme_atlas/<model>.json); a household only places its conversations on it
(src/theme_map.py, `light`). A household whose model has no file has no map,
and the view says nothing of it.

    python scripts/build_theme_atlas.py embed  <corpus.yaml> <vectors.npy>
    python scripts/build_theme_atlas.py layout <vectors.npy> <model>

`embed` sends the subjects below — nothing else — to the configured provider.
`layout` needs umap-learn, which the servers do not have and never need.
"""

from __future__ import annotations

import asyncio
import base64
import json
import re
import sys
from pathlib import Path

import numpy as np

CORPUS = Path(__file__).resolve().parent.parent
for p in (str(CORPUS.parents[1]), str(CORPUS)):
    if p not in sys.path:
        sys.path.insert(0, p)

# region (fr / en), then its subjects (fr / en)
SUBJECTS: list[tuple[str, str, str]] = [
    ("Sciences de la nature / Natural sciences",
     "physique et mécanique quantique|astronomie et cosmologie|chimie|biologie et évolution|génétique|animaux et zoologie|plantes et botanique|géologie et volcans|météo et climat|océans",
     "physics and quantum mechanics|astronomy and cosmology|chemistry|biology and evolution|genetics|animals and zoology|plants and botany|geology and volcanoes|weather and climate|oceans"),
    ("Corps et santé / Body and health",
     "médecine et maladies|médicaments|nutrition et régime|sommeil|sport et musculation|course à pied et endurance|natation|yoga et respiration|anatomie et douleur|dentiste et soins",
     "medicine and illness|medication|nutrition and diet|sleep|sport and strength training|running and endurance|swimming|yoga and breathing|anatomy and pain|dentist and care"),
    ("Esprit / Mind",
     "psychologie|neurosciences et conscience|émotions et anxiété|psychothérapie et psychanalyse|rêves|mémoire et apprentissage|addictions|méditation|développement de l'enfant|personnalité et relations",
     "psychology|neuroscience and consciousness|emotions and anxiety|psychotherapy and psychoanalysis|dreams|memory and learning|addictions|meditation|child development|personality and relationships"),
    ("Mathématiques et logique / Mathematics and logic",
     "mathématiques|probabilités et statistiques|logique et raisonnement|géométrie|théorie des jeux|jeux de société et échecs|énigmes",
     "mathematics|probability and statistics|logic and reasoning|geometry|game theory|board games and chess|puzzles"),
    ("Informatique / Computing",
     "programmation web|développement d'applications mobiles|bases de données|serveurs et administration système|réseaux et sécurité informatique|algorithmes|logiciels libres|systèmes d'exploitation et ordinateurs|ligne de commande et scripts|tests et débogage",
     "web programming|mobile app development|databases|servers and system administration|networks and computer security|algorithms|free software|operating systems and computers|command line and scripts|testing and debugging"),
    ("Intelligence artificielle / Artificial intelligence",
     "grands modèles de langage|agents et assistants IA|apprentissage automatique|éthique et risques de l'IA|génération d'images par IA|reconnaissance et synthèse vocale|robotique",
     "large language models|AI agents and assistants|machine learning|ethics and risks of AI|AI image generation|speech recognition and synthesis|robotics"),
    ("Techniques et objets / Techniques and objects",
     "électronique et domotique|voitures et mécanique|vélo|outils et bricolage|architecture et bâtiment|rénovation et plomberie|énergie et chauffage|appareils photo et vidéo|téléphones et gadgets",
     "electronics and home automation|cars and mechanics|cycling|tools and DIY|architecture and building|renovation and plumbing|energy and heating|cameras and video gear|phones and gadgets"),
    ("Travail et économie / Work and economy",
     "entreprise et création de société|coopératives et associations|marketing et communication|gestion de projet et organisation|emploi et carrière|finance et investissement|comptabilité et impôts|banque et assurance|commerce et prix|management et réunions",
     "business and starting a company|cooperatives and non-profits|marketing and communication|project management and organisation|jobs and career|finance and investment|accounting and taxes|banking and insurance|trade and prices|management and meetings"),
    ("Société et politique / Society and politics",
     "politique et élections|droit et contrats|géopolitique et guerres|Europe et institutions|immigration et identité|écologie et environnement|éducation et école|médias et journalisme|inégalités et justice sociale|féminisme et genre|vie privée et surveillance",
     "politics and elections|law and contracts|geopolitics and wars|Europe and institutions|immigration and identity|ecology and environment|education and school|media and journalism|inequality and social justice|feminism and gender|privacy and surveillance"),
    ("Histoire et territoires / History and places",
     "Antiquité|Moyen Âge|histoire moderne et révolutions|guerres mondiales|archéologie|géographie et pays|villes et urbanisme|généalogie|voyages et tourisme|cartes et itinéraires",
     "Antiquity|Middle Ages|modern history and revolutions|world wars|archaeology|geography and countries|cities and urban planning|genealogy|travel and tourism|maps and routes"),
    ("Pensée et croyances / Thought and beliefs",
     "philosophie|éthique et morale|religions et christianisme|bouddhisme et sagesses orientales|islam et judaïsme|spiritualité et mystique|mythologie|sociologie|anthropologie|mort et deuil",
     "philosophy|ethics and morality|religions and Christianity|Buddhism and Eastern wisdom|Islam and Judaism|spirituality and mysticism|mythology|sociology|anthropology|death and grief"),
    ("Langues et lettres / Languages and letters",
     "linguistique et étymologie|traduction|orthographe et grammaire|apprentissage des langues|romans et littérature|poésie|écriture et style|bibliothèques et livres numériques|essais et critique|correspondance et courriels",
     "linguistics and etymology|translation|spelling and grammar|language learning|novels and literature|poetry|writing and style|libraries and e-books|essays and criticism|letters and emails"),
    ("Arts / Arts",
     "peinture et dessin|photographie|musique classique|chansons et musique populaire|jouer d'un instrument|cinéma|séries télévisées|théâtre et danse|design graphique et typographie|jeux vidéo|podcasts et radio",
     "painting and drawing|photography|classical music|songs and popular music|playing an instrument|cinema|television series|theatre and dance|graphic design and typography|video games|podcasts and radio"),
    ("Vie quotidienne / Everyday life",
     "cuisine et recettes|vins et boissons|jardinage|maison et décoration|ménage et rangement|vêtements et mode|animaux de compagnie|fêtes et cadeaux|achats et consommation|administration et papiers",
     "cooking and recipes|wine and drinks|gardening|home and decoration|cleaning and tidying|clothes and fashion|pets|celebrations and gifts|shopping and consumption|administration and paperwork"),
    ("Liens / Bonds",
     "vie de couple et amour|famille et parentalité|adolescents|amitié|conflits et communication|séparation et divorce|vie de quartier et voisins|vieillir et parents âgés|réseaux sociaux|sexualité",
     "couples and love|family and parenting|teenagers|friendship|conflict and communication|separation and divorce|neighbourhood and neighbours|ageing and elderly parents|social networks|sexuality"),
]
INSTRUCT = "Instruct: Given a subject, retrieve messages a person wrote about this subject\nQuery: "


def subjects() -> tuple[list[dict], list[dict]]:
    regions, topics = [], []
    for r, (region, fr, en) in enumerate(SUBJECTS):
        a, b = region.split(" / ")
        regions.append({"fr": a, "en": b})
        fs, es = fr.split("|"), en.split("|")
        assert len(fs) == len(es), region
        topics += [{"r": r, "fr": f, "en": e} for f, e in zip(fs, es)]
    return regions, topics


def atlas_file(model: str) -> Path:
    return CORPUS / "src" / "theme_atlas" / (re.sub(r"[^A-Za-z0-9.]+", "-", model.split("/")[-1].lower()) + ".json")


async def embed(config: str, out: str) -> None:
    from src.config import load_config
    from src.embedder import Embedder

    regions, topics = subjects()
    e = Embedder(load_config(Path(config)).embedding)
    # Both languages, averaged: the place of a subject is not that of a word.
    texts = [f"{INSTRUCT}{t[l]} ({regions[t['r']][l]})" for l in ("fr", "en") for t in topics]
    vectors: list = []
    for i in range(0, len(texts), 32):
        vectors += (await e.embed_batch(texts[i:i + 32])).vectors
    V = np.array(vectors, dtype=np.float32)
    V /= np.linalg.norm(V, axis=1, keepdims=True)
    np.save(out, V[:len(topics)] + V[len(topics):])
    print("embedded", V.shape)


def layout(vectors: str, model: str) -> None:
    import umap

    regions, topics = subjects()
    raw = np.load(vectors)
    T = raw / np.linalg.norm(raw, axis=1, keepdims=True)
    T = T - T.mean(axis=0)
    T /= np.linalg.norm(T, axis=1, keepdims=True)
    y = np.array([t["r"] for t in topics])
    P = umap.UMAP(n_neighbors=14, min_dist=0.9, spread=1.6, metric="cosine", random_state=7, target_weight=0.12).fit_transform(T, y=y)
    P = (P - P.min(0)) / (P.max(0) - P.min(0))
    P0 = P.copy()
    # Push apart what would be written on top of each other.
    for _ in range(400):
        d = P[:, None] - P[None]
        r = np.sqrt((d ** 2).sum(-1)) + 1e-9
        f = np.clip(0.075 - r, 0, None)
        np.fill_diagonal(f, 0)
        P = P + (d / r[..., None] * f[..., None]).sum(1) * 0.25 + (P0 - P) * 0.01
    P = (P - P.min(0)) / (P.max(0) - P.min(0))
    for t, (px, py) in zip(topics, P):
        t["x"], t["y"] = round(float(px), 4), round(float(py), 4)
    unit = raw / np.linalg.norm(raw, axis=1, keepdims=True)
    f = atlas_file(model)
    f.parent.mkdir(exist_ok=True)
    f.write_text(json.dumps({
        "model": model, "dims": int(raw.shape[1]), "regions": regions, "topics": topics,
        "vectors_f16": base64.b64encode(unit.astype("<f2").tobytes()).decode(),
    }, ensure_ascii=False) + "\n", encoding="utf-8")
    near = np.argsort(-(T @ T.T), axis=1)[:, 1]
    print(f, "nearest in the same region:", round(float((y[near] == y).mean()), 2))


if __name__ == "__main__":
    if len(sys.argv) == 4 and sys.argv[1] == "embed":
        asyncio.run(embed(sys.argv[2], sys.argv[3]))
    elif len(sys.argv) == 4 and sys.argv[1] == "layout":
        layout(sys.argv[2], sys.argv[3])
    else:
        sys.exit(__doc__)
