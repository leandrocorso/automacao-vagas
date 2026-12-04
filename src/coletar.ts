import "dotenv/config";
import { chromium, Locator, Page } from "playwright";
import path from "node:path";
import { inserirVaga, vagaExistePorLinkedinId } from "./db.js";
import {
  carregarConfiguracaoBuscaLocal,
  encontrarTermoBloqueado,
  pontuarTituloPositivo,
} from "./otimizarBusca.js";

const BROWSER_DATA_DIR = path.resolve(process.cwd(), "browser-data");
const DEBUG_SCREENSHOT_PATH = path.resolve(process.cwd(), "debug-coleta.png");
const SELETOR_CARDS =
  'li[data-occludable-job-id], [data-job-id], a[href*="/jobs/view/"]';
const META_VAGAS_NOVAS = process.env.META_VAGAS_NOVAS
  ? parseInt(process.env.META_VAGAS_NOVAS, 10)
  : 20;
const MAX_PAGINAS = 10;

function idNumericoValido(id: string | null | undefined): id is string {
  return Boolean(id && /^\d+$/.test(id.trim()));
}

function limparTextoUnico(texto: string): string {
  const linhas = texto
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean);
  if (linhas.length === 0) return "";
  if (linhas.length >= 2 && linhas[0] === linhas[1]) {
    return linhas[0];
  }
  return linhas[0];
}

function formatarSlugEmpresa(href: string): string {
  const match = href.match(/\/company\/([^/?#]+)/i);
  if (!match?.[1]) return "";

  let slug = match[1];
  try {
    slug = decodeURIComponent(slug);
  } catch {
    // Mantém slug bruto caso decodeURIComponent falhe
  }

  slug = slug.trim();
  if (!slug || /^\d+$/.test(slug)) return "";

  return slug
    .split(/[-_]+/)
    .filter(Boolean)
    .map((palavra) => palavra.charAt(0).toUpperCase() + palavra.slice(1))
    .join(" ");
}

async function obterTextoPrimeiroSeletor(
  page: Page,
  seletores: string[]
): Promise<string> {
  for (const seletor of seletores) {
    const loc = page.locator(seletor).first();
    if ((await loc.count()) > 0 && (await loc.isVisible().catch(() => false))) {
      const txt = (await loc.innerText().catch(() => "")).trim();
      if (txt) return limparTextoUnico(txt);
    }
  }
  return "";
}

async function clicarVerMaisSeExistir(box: Locator, page: Page): Promise<void> {
  const padraoVerMais =
    /^(…\s*)?(ver mais|exibir mais|mostrar mais|mais|see more|show more|more)$/i;

  // Verifica botão tanto dentro do próprio box quanto no container pai imediato
  const escopos = [box, box.locator("..")];

  for (const escopo of escopos) {
    const botoesTestId = escopo.locator('[data-testid="expandable-text-button"]');
    if ((await botoesTestId.count()) > 0) {
      const btn = botoesTestId.first();
      if (await btn.isVisible().catch(() => false)) {
        const txt = (await btn.innerText().catch(() => "")).trim();
        if (!/menos|less/i.test(txt)) {
          await btn.scrollIntoViewIfNeeded().catch(() => {});
          await btn.click({ timeout: 3000 }).catch(() => {});
          await page.waitForTimeout(400);
          return;
        }
      }
    }

    const candidatos = escopo.locator('button, [role="button"]');
    const total = await candidatos.count();
    for (let i = 0; i < total; i++) {
      const btn = candidatos.nth(i);
      if (!(await btn.isVisible().catch(() => false))) continue;
      const texto = (await btn.innerText().catch(() => ""))
        .replace(/\.\.\./g, "…")
        .trim();
      if (
        padraoVerMais.test(texto) ||
        /ver mais|exibir mais|see more/i.test(texto)
      ) {
        await btn.scrollIntoViewIfNeeded().catch(() => {});
        await btn.click({ timeout: 3000 }).catch(() => {});
        await page.waitForTimeout(400);
        return;
      }
    }
  }
}

async function extrairDescricaoDaPaginaVaga(page: Page): Promise<string> {
  await page
    .locator(
      '[data-testid="expandable-text-box"], .jobs-description__content, #job-details'
    )
    .first()
    .waitFor({ state: "attached", timeout: 12000 })
    .catch(() => {});

  let boxAlvo: Locator | null = null;

  // 1. Prioriza o [data-testid="expandable-text-box"] logo após o <h2> "Sobre a vaga" / "Sobe a vaga"
  const h2SobreVaga = page
    .locator("h2", { hasText: /sobr?e a vaga|about the job/i })
    .first();

  if ((await h2SobreVaga.count()) > 0) {
    const posH2 = h2SobreVaga.locator(
      'xpath=following::*[@data-testid="expandable-text-box"][1]'
    );
    if ((await posH2.count()) > 0) {
      boxAlvo = posH2;
    }
  }

  // 2. Fallback para o primeiro [data-testid="expandable-text-box"] da página
  if (!boxAlvo) {
    const primeiroExpandable = page
      .locator('[data-testid="expandable-text-box"]')
      .first();
    if ((await primeiroExpandable.count()) > 0) {
      boxAlvo = primeiroExpandable;
    }
  }

  if (boxAlvo) {
    await boxAlvo.scrollIntoViewIfNeeded().catch(() => {});
    await clicarVerMaisSeExistir(boxAlvo, page);

    const texto = (await boxAlvo.innerText().catch(() => ""))
      .replace(/\n?\s*(…\s*)?(ver menos|exibir menos|mostrar menos|menos|see less|show less)\s*$/i, "")
      .trim();

    if (texto) return texto;
  }

  // 3. Fallback legado caso a vaga abra no layout antigo
  const legado = page
    .locator(".jobs-description__content, #job-details, .jobs-box__html-content")
    .first();
  if ((await legado.count()) > 0) {
    return (await legado.innerText().catch(() => "")).trim();
  }

  return "";
}

async function extrairEmpresaDaPaginaVaga(page: Page): Promise<string> {
  const linksLoc = page.locator('a[href*="/company/"]');
  const total = await linksLoc.count();

  interface CandidatoEmpresa {
    href: string;
    texto: string;
    temLife: boolean;
    visivel: boolean;
  }

  const candidatos: CandidatoEmpresa[] = [];

  for (let i = 0; i < total; i++) {
    const link = linksLoc.nth(i);
    const href = (await link.getAttribute("href")) ?? "";
    if (!href.includes("/company/")) continue;

    const visivel = await link.isVisible().catch(() => false);
    const textoBruto = visivel
      ? (await link.innerText().catch(() => "")).trim()
      : "";
    const textoLimpo = limparTextoUnico(textoBruto);
    const textoUtil =
      textoLimpo && !/^(seguir|follow|saiba mais|learn more)$/i.test(textoLimpo)
        ? textoLimpo
        : "";

    candidatos.push({
      href,
      texto: textoUtil,
      temLife: href.toLowerCase().includes("/life"),
      visivel,
    });
  }

  const comLife = candidatos.filter((c) => c.temLife);
  const semLife = candidatos.filter((c) => !c.temLife);

  // Prioridade 1: links com /life e texto visível
  const lifeComTexto = comLife.find((c) => Boolean(c.texto));
  if (lifeComTexto) return lifeComTexto.texto;

  // Prioridade 2: links com /life usando o slug formatado como fallback
  for (const c of comLife) {
    const nomeSlug = formatarSlugEmpresa(c.href);
    if (nomeSlug) return nomeSlug;
  }

  // Prioridade 3: demais links /company/ com texto visível
  const geralComTexto = semLife.find((c) => Boolean(c.texto));
  if (geralComTexto) return geralComTexto.texto;

  // Prioridade 4: demais links /company/ usando o slug formatado como fallback
  for (const c of semLife) {
    const nomeSlug = formatarSlugEmpresa(c.href);
    if (nomeSlug) return nomeSlug;
  }

  return (
    (await obterTextoPrimeiroSeletor(page, [
      ".job-details-jobs-unified-top-card__company-name",
      ".jobs-unified-top-card__company-name",
    ])) || "Empresa não identificada"
  );
}

async function detectarEasyApply(page: Page): Promise<boolean> {
  const seletoresBotao = [
    ".jobs-apply-button--top-card button",
    ".jobs-s-apply button",
    ".jobs-details__main-content button.jobs-apply-button",
    "button.jobs-apply-button",
    'a[href*="openSDUIApplyFlow"]',
  ];

  for (const seletor of seletoresBotao) {
    const botoes = page.locator(seletor);
    const total = await botoes.count();
    for (let i = 0; i < total; i++) {
      const botao = botoes.nth(i);
      if (!(await botao.isVisible().catch(() => false))) continue;
      if (seletor.includes("openSDUIApplyFlow")) return true;

      const texto = (await botao.innerText().catch(() => "")).toLowerCase();
      const aria = ((await botao.getAttribute("aria-label")) ?? "").toLowerCase();
      if (
        /candidatura simplificada|easy apply/i.test(texto) ||
        /candidatura simplificada|easy apply/i.test(aria)
      ) {
        return true;
      }
    }
  }

  const porRoleBotao = page
    .locator("main")
    .getByRole("button", { name: /candidatura simplificada|easy apply/i })
    .first();
  if (await porRoleBotao.isVisible().catch(() => false)) return true;

  const porRoleLink = page
    .locator("main")
    .getByRole("link", { name: /candidatura simplificada|easy apply/i })
    .first();
  return await porRoleLink.isVisible().catch(() => false);
}

async function rolarListaDeVagas(page: Page): Promise<void> {
  const containers = [
    ".jobs-search-results-list",
    ".scaffold-layout__list > div",
    ".jobs-search-two-pane__results-list",
  ];

  for (const sel of containers) {
    const container = page.locator(sel).first();
    if ((await container.count()) > 0) {
      for (let step = 0; step < 5; step++) {
        await container
          .evaluate((el) => {
            el.scrollBy(0, 700);
          })
          .catch(() => {});
        await page.waitForTimeout(350);
      }
      return;
    }
  }

  await page.mouse.wheel(0, 2000);
  await page.waitForTimeout(500);
}

async function extrairIdDoCard(card: Locator): Promise<string | null> {
  // 1. Tenta atributo data-occludable-job-id
  const occludableDireto = (
    await card.getAttribute("data-occludable-job-id")
  )?.trim();
  if (idNumericoValido(occludableDireto)) return occludableDireto;

  const occludableInterno = card.locator("[data-occludable-job-id]").first();
  if ((await occludableInterno.count()) > 0) {
    const val = (
      await occludableInterno.getAttribute("data-occludable-job-id")
    )?.trim();
    if (idNumericoValido(val)) return val;
  }

  // 2. Tenta atributo data-job-id
  const jobIdDireto = (await card.getAttribute("data-job-id"))?.trim();
  if (idNumericoValido(jobIdDireto)) return jobIdDireto;

  const jobIdInterno = card.locator("[data-job-id]").first();
  if ((await jobIdInterno.count()) > 0) {
    const val = (await jobIdInterno.getAttribute("data-job-id"))?.trim();
    if (idNumericoValido(val)) return val;
  }

  // 3. Tenta regex /\/jobs\/view\/(\d+)/ no href do link interno (ou do próprio elemento)
  const linkInterno = card.locator('a[href*="/jobs/view/"]').first();
  const href =
    (await linkInterno.count()) > 0
      ? await linkInterno.getAttribute("href")
      : await card.getAttribute("href");

  if (href) {
    const match = href.match(/\/jobs\/view\/(\d+)/);
    if (match?.[1]) return match[1];
  }

  return null;
}

function construirUrlPaginada(
  baseUrl: string,
  offset: number,
  keywords?: string
): string {
  const url = new URL(baseUrl);
  if (keywords) {
    url.searchParams.set("keywords", keywords);
    url.searchParams.delete("currentJobId");
    url.searchParams.delete("referralSearchId");
  }
  if (offset > 0) {
    url.searchParams.set("start", String(offset));
  } else {
    url.searchParams.delete("start");
  }
  return url.toString();
}

async function coletarVagas(): Promise<void> {
  const searchUrl = process.env.LINKEDIN_SEARCH_URL?.trim();
  if (!searchUrl) {
    throw new Error(
      "Variável LINKEDIN_SEARCH_URL não definida no arquivo .env."
    );
  }

  const semOtimizacao = process.argv.slice(2).includes("--sem-otimizacao");
  const configBusca = semOtimizacao ? null : carregarConfiguracaoBuscaLocal();

  const buscas: Array<{ nome: string; keywords?: string }> =
    configBusca && configBusca.queries.length > 0
      ? configBusca.queries.map((q) => ({
          nome: q.nome,
          keywords: q.keywords,
        }))
      : [{ nome: "Busca padrão (.env)" }];

  const termosBloqueados = configBusca?.termos_bloqueados_titulo ?? [];
  const termosPositivos = configBusca?.termos_positivos_titulo ?? [];

  if (configBusca && configBusca.queries.length > 0) {
    console.log(
      `Configuração otimizada carregada (${buscas.length} frentes de busca, ${termosBloqueados.length} termos bloqueados no título).`
    );
  } else {
    console.log(
      "Usando busca padrão do .env (dica: rode 'npm run otimizar-busca' para gerar queries otimizadas a partir do Google Drive)."
    );
  }

  console.log(
    `Iniciando coleta de vagas (meta: ${META_VAGAS_NOVAS} vagas novas, frentes: ${buscas.length})...`
  );

  const context = await chromium.launchPersistentContext(BROWSER_DATA_DIR, {
    headless: false,
    locale: "pt-BR",
    timezoneId: "America/Sao_Paulo",
    args: ["--disable-dev-shm-usage", "--lang=pt-BR"],
    slowMo: 100,
    viewport: { width: 1366, height: 850 },
  });

  let novasSalvas = 0;
  let totalDescartadasPreFiltro = 0;
  const idsVistosNestaExecucao = new Set<string>();

  try {
    const page = context.pages()[0] ?? (await context.newPage());

    for (
      let buscaIdx = 0;
      buscaIdx < buscas.length && novasSalvas < META_VAGAS_NOVAS;
      buscaIdx++
    ) {
      const busca = buscas[buscaIdx];
      const queriesRestantes = buscas.length - buscaIdx;
      const metaEstaBusca = Math.ceil(
        (META_VAGAS_NOVAS - novasSalvas) / queriesRestantes
      );
      const maxPaginasEstaBusca = buscas.length > 1 ? 4 : MAX_PAGINAS;
      let salvasNestaBusca = 0;
      let sessaoBloqueada = false;

      if (buscas.length > 1) {
        console.log(
          `\n=== Frente ${buscaIdx + 1}/${buscas.length}: ${busca.nome} (meta parcial: ${metaEstaBusca}) ===`
        );
      }

      for (
        let paginaIdx = 0;
        paginaIdx < maxPaginasEstaBusca &&
        salvasNestaBusca < metaEstaBusca &&
        novasSalvas < META_VAGAS_NOVAS;
        paginaIdx++
      ) {
        const offset = paginaIdx * 25;
        const urlPagina = construirUrlPaginada(
          searchUrl,
          offset,
          busca.keywords
        );
        console.log(
          `\n[Página ${paginaIdx + 1}/${maxPaginasEstaBusca}] Acessando: ${urlPagina}`
        );

        await page.goto(urlPagina, { waitUntil: "domcontentloaded" });

        const cards = page.locator(SELETOR_CARDS);
        const encontrouPresenca = await cards
          .first()
          .waitFor({ state: "attached", timeout: 12000 })
          .then(() => true)
          .catch(() => false);

        if (encontrouPresenca) {
          await rolarListaDeVagas(page);
        }

        const totalCards = await cards.count();

        if (totalCards === 0) {
          const urlFinal = page.url();
          console.log(
            "Nenhum card de vaga encontrado nesta página. Encerrando frente de busca."
          );
          console.log(`URL atual: ${urlFinal}`);
          await page.screenshot({ path: DEBUG_SCREENSHOT_PATH, fullPage: true });
          console.log(`Screenshot salvo em: ${DEBUG_SCREENSHOT_PATH}`);
          if (
            urlFinal.includes("/login") ||
            urlFinal.includes("/authwall") ||
            urlFinal.includes("/checkpoint")
          ) {
            console.warn(
              "Aviso: a página indica bloqueio/login/checkpoint. Verifique o debug-coleta.png ou rode 'npm run login'."
            );
            sessaoBloqueada = true;
          }
          break;
        }

        console.log(
          `Encontrados ${totalCards} elementos candidatos na página ${paginaIdx + 1}.`
        );

        // Extrai todos os IDs candidatos da página de busca antes de navegar para /jobs/view/<id>/
        const filaDaPagina: Array<{ linkedinId: string; tituloCard: string }> =
          [];
        let novosIdsNaPagina = 0;

        for (let i = 0; i < totalCards; i++) {
          const card = cards.nth(i);
          const linkedinId = await extrairIdDoCard(card);
          if (!linkedinId) continue;

          if (idsVistosNestaExecucao.has(linkedinId)) continue;
          idsVistosNestaExecucao.add(linkedinId);
          novosIdsNaPagina++;

          if (vagaExistePorLinkedinId(linkedinId)) {
            console.log(`  - [${linkedinId}] Já existe no banco, pulando.`);
            continue;
          }

          const linkTitulo = card
            .locator("a.job-card-container__link, a.job-card-list__title--link, a")
            .first();
          const tituloCard = limparTextoUnico(
            (await linkTitulo.count()) > 0
              ? await linkTitulo.innerText().catch(() => "")
              : await card.innerText().catch(() => "")
          );

          if (tituloCard && termosBloqueados.length > 0) {
            const termoBloqueado = encontrarTermoBloqueado(
              tituloCard,
              termosBloqueados
            );
            if (termoBloqueado) {
              totalDescartadasPreFiltro++;
              console.log(
                `  x [${linkedinId}] Pré-filtro descartou "${tituloCard}" (termo: "${termoBloqueado}")`
              );
              continue;
            }
          }

          filaDaPagina.push({ linkedinId, tituloCard });
        }

        if (novosIdsNaPagina === 0) {
          if (paginaIdx === 0 && buscaIdx === 0) {
            console.log(`URL atual: ${page.url()}`);
            await page.screenshot({
              path: DEBUG_SCREENSHOT_PATH,
              fullPage: true,
            });
            console.log(`Screenshot salvo em: ${DEBUG_SCREENSHOT_PATH}`);
          }
          console.log(
            "Nenhuma vaga inédita encontrada nesta página. Encerrando frente de busca."
          );
          break;
        }

        if (termosPositivos.length > 0 && filaDaPagina.length > 1) {
          filaDaPagina.sort(
            (a, b) =>
              pontuarTituloPositivo(b.tituloCard, termosPositivos) -
              pontuarTituloPositivo(a.tituloCard, termosPositivos)
          );
        }

        // Visita /jobs/view/<id>/ para cada vaga nova até atingir a meta
        for (const item of filaDaPagina) {
          if (novasSalvas >= META_VAGAS_NOVAS || salvasNestaBusca >= metaEstaBusca) {
            break;
          }

          const { linkedinId, tituloCard } = item;
          const urlCanonica = `https://www.linkedin.com/jobs/view/${linkedinId}/`;

          try {
            await page.goto(urlCanonica, { waitUntil: "domcontentloaded" });
            await page.waitForTimeout(1200);

            const encerradaLoc = page
              .locator("main")
              .getByText(
                /não aceita mais candidaturas|no longer accepting applications|candidaturas encerradas/i
              )
              .first();
            if (await encerradaLoc.isVisible().catch(() => false)) {
              console.log(
                `  - [${linkedinId}] Vaga encerrada ("Não aceita mais candidaturas"), ignorando.`
              );
              continue;
            }

            const tituloPagina = await obterTextoPrimeiroSeletor(page, [
              "main h1",
              ".job-details-jobs-unified-top-card__job-title",
              ".jobs-unified-top-card__job-title",
              "h1",
            ]);
            const tituloDoc = (await page.title().catch(() => ""))
              .replace(/\s*\|\s*LinkedIn.*$/i, "")
              .trim();

            const titulo =
              tituloPagina || tituloCard || tituloDoc || "Título não identificado";

            if (termosBloqueados.length > 0) {
              const termoBloqueado = encontrarTermoBloqueado(
                titulo,
                termosBloqueados
              );
              if (termoBloqueado) {
                totalDescartadasPreFiltro++;
                console.log(
                  `  x [${linkedinId}] Pré-filtro descartou "${titulo}" (termo: "${termoBloqueado}")`
                );
                continue;
              }
            }

            const descricao = await extrairDescricaoDaPaginaVaga(page);
            if (!descricao) {
              console.warn(
                `  ! [${linkedinId}] Descrição vazia em ${urlCanonica}, ignorando.`
              );
              continue;
            }

            const empresa = await extrairEmpresaDaPaginaVaga(page);
            const easyApply = await detectarEasyApply(page);

            const inserida = inserirVaga({
              linkedin_id: linkedinId,
              url: urlCanonica,
              titulo,
              empresa,
              descricao,
              easy_apply: easyApply,
            });

            if (inserida) {
              novasSalvas++;
              salvasNestaBusca++;
              console.log(
                `  + [${novasSalvas}/${META_VAGAS_NOVAS}] Salva: "${titulo}" @ ${empresa} (${
                  easyApply ? "Easy Apply" : "Externa"
                })`
              );
            }

            await page.waitForTimeout(900 + Math.floor(Math.random() * 700));
          } catch (errVaga) {
            console.warn(
              `  ! Erro ao capturar detalhes da vaga ${linkedinId}:`,
              errVaga instanceof Error ? errVaga.message : errVaga
            );
          }
        }
      }

      if (sessaoBloqueada) {
        break;
      }
    }
  } finally {
    await context.close();
  }

  const resumoFiltro =
    totalDescartadasPreFiltro > 0
      ? ` (${totalDescartadasPreFiltro} descartada(s) pelo pré-filtro de título)`
      : "";
  console.log(
    `\nColeta concluída! Total de vagas novas salvas hoje: ${novasSalvas}${resumoFiltro}`
  );
}

coletarVagas().catch((err) => {
  console.error("Erro na coleta de vagas:", err);
  process.exit(1);
});
