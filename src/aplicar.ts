import "dotenv/config";
import * as fs from "node:fs";
import * as path from "node:path";
import * as readline from "node:readline/promises";
import { stdin as input, stdout as output } from "node:process";
import { chromium, Locator, Page } from "playwright";
import {
  buscarVagaPorIdentificador,
  listarVagasAnalisadas,
  registrarResultadoAplicacao,
  salvarDriveUrlVaga,
  VagaRow,
} from "./db.js";
import { gerarSlug, obterPastaSaidaVaga } from "./gerarMateriais.js";
import {
  PerguntaTriagem,
  responderPerguntasTriagem,
  TipoCampoFormulario,
} from "./responderTriagem.js";
import {
  baixarCurriculoDaVagaDoDrive,
  enviarScreenshotErroParaDrive,
} from "./drive.js";

const BROWSER_DATA_DIR = path.resolve(process.cwd(), "browser-data");
const ERROS_DIR = path.resolve(process.cwd(), "erros");
const MAX_ETAPAS_MODAL = 18;
const MAX_EXPERIENCIAS_RECENTES = 4;
const REGEX_CIRILICO = /[\u0400-\u04FF]/;

const MAPA_CIDADES_CIRILICO: Array<{ padrao: RegExp; cidadeLatina: string }> = [
  { padrao: /куритиб/i, cidadeLatina: "Curitiba, Paraná, Brasil" },
  {
    padrao: /порту[-\s]?алегр/i,
    cidadeLatina: "Porto Alegre, Rio Grande do Sul, Brasil",
  },
  { padrao: /сан[-\s]?паул/i, cidadeLatina: "São Paulo, São Paulo, Brasil" },
  {
    padrao: /рио[-\s]?де[-\s]?жанейр/i,
    cidadeLatina: "Rio de Janeiro, Rio de Janeiro, Brasil",
  },
  {
    padrao: /флорианополис/i,
    cidadeLatina: "Florianópolis, Santa Catarina, Brasil",
  },
  {
    padrao: /белу[-\s]?оризонт/i,
    cidadeLatina: "Belo Horizonte, Minas Gerais, Brasil",
  },
  { padrao: /бразилиа/i, cidadeLatina: "Brasília, Distrito Federal, Brasil" },
];

function resolverCidadeLatinaParaTexto(textoComCirilico: string): string {
  for (const item of MAPA_CIDADES_CIRILICO) {
    if (item.padrao.test(textoComCirilico)) {
      return item.cidadeLatina;
    }
  }
  if (/hogarth/i.test(textoComCirilico)) {
    return "Porto Alegre, Rio Grande do Sul, Brasil";
  }
  if (/casas bahia/i.test(textoComCirilico)) {
    return "São Paulo, São Paulo, Brasil";
  }
  return "Curitiba, Paraná, Brasil";
}

interface CampoMapeado {
  pergunta: PerguntaTriagem;
  locator: Locator;
  subtipo?: "native-select" | "combobox";
}

function extrairArgumentosCli(argv: string[]): {
  identificador: string | null;
  modo: "auto" | "id" | "linkedin_id";
} {
  const args = argv.slice(2);

  for (const arg of args) {
    if (arg.startsWith("--id=")) {
      return { identificador: arg.slice("--id=".length).trim(), modo: "id" };
    }
    if (arg.startsWith("--vaga=")) {
      return {
        identificador: arg.slice("--vaga=".length).trim(),
        modo: "linkedin_id",
      };
    }
  }

  const posicional = args.find((arg) => !arg.startsWith("-"));
  if (posicional) {
    return { identificador: posicional.trim(), modo: "auto" };
  }

  return { identificador: null, modo: "auto" };
}

function exibirAjudaComVagas(): void {
  console.error(
    "Uso:\n" +
      "  npm run aplicar -- <ID_OU_LINKEDIN_ID>\n" +
      "  npx tsx src/aplicar.ts --id=<ID_BANCO>\n" +
      "  npx tsx src/aplicar.ts --vaga=<LINKEDIN_ID>\n"
  );

  const vagas = listarVagasAnalisadas().slice(0, 15);
  if (vagas.length > 0) {
    console.error("Vagas disponíveis no banco:");
    for (const v of vagas) {
      const nota = (v.nota ?? 0).toFixed(1);
      const tipo = v.easy_apply ? "Easy Apply" : "Externa";
      console.error(
        `  - ID #${v.id} | linkedin_id=${v.linkedin_id} | Nota ${nota} | [${v.status}] ${v.titulo} @ ${v.empresa} (${tipo})`
      );
    }
  }
}

async function detectarVagaEncerrada(page: Page): Promise<boolean> {
  const padraoEncerrada =
    /não aceita mais candidaturas|no longer accepting applications|candidaturas encerradas/i;

  const avisoTexto = page.locator("main").getByText(padraoEncerrada).first();
  if (await avisoTexto.isVisible().catch(() => false)) {
    return true;
  }

  const seletorLegado = page
    .locator(
      ".jobs-details-top-card__apply-error, figure.artdeco-inline-feedback--error"
    )
    .filter({ hasText: padraoEncerrada })
    .first();

  return await seletorLegado.isVisible().catch(() => false);
}

async function localizarBotaoEasyApply(page: Page): Promise<Locator | null> {
  const seletores = [
    ".jobs-apply-button--top-card button",
    ".jobs-s-apply button",
    ".jobs-details__main-content button.jobs-apply-button",
    "button.jobs-apply-button",
    'a[href*="openSDUIApplyFlow"]',
  ];

  for (const sel of seletores) {
    const candidatos = page.locator(sel);
    const total = await candidatos.count();
    for (let i = 0; i < total; i++) {
      const el = candidatos.nth(i);
      if (!(await el.isVisible().catch(() => false))) continue;
      if (sel.includes("openSDUIApplyFlow")) return el;

      const txt = (await el.innerText().catch(() => "")).toLowerCase();
      const aria = ((await el.getAttribute("aria-label")) ?? "").toLowerCase();
      if (
        /candidatura simplificada|easy apply/i.test(txt) ||
        /candidatura simplificada|easy apply/i.test(aria)
      ) {
        return el;
      }
    }
  }

  const porRoleBotao = page
    .locator("main")
    .getByRole("button", { name: /candidatura simplificada|easy apply/i })
    .first();
  if (await porRoleBotao.isVisible().catch(() => false)) return porRoleBotao;

  const porRoleLink = page
    .locator("main")
    .getByRole("link", { name: /candidatura simplificada|easy apply/i })
    .first();
  if (await porRoleLink.isVisible().catch(() => false)) return porRoleLink;

  return null;
}

async function obterContainerFormulario(page: Page): Promise<Locator> {
  const seletorCandidatos =
    'dialog[open], [aria-modal="true"], [role="dialog"], .jobs-easy-apply-modal, .artdeco-modal';

  const prazo = Date.now() + 10000;

  while (Date.now() < prazo) {
    const porRole = page.getByRole("dialog");
    const qtdRole = await porRole.count();
    for (let i = 0; i < qtdRole; i++) {
      const d = porRole.nth(i);
      if (!(await d.isVisible().catch(() => false))) continue;
      const qtdBotoes = await d.locator("button").count();
      if (qtdBotoes > 0) return d;
    }

    const candidatos = page.locator(seletorCandidatos);
    const total = await candidatos.count();
    for (let i = 0; i < total; i++) {
      const el = candidatos.nth(i);
      if (!(await el.isVisible().catch(() => false))) continue;
      const qtdBotoes = await el.locator("button").count();
      if (qtdBotoes > 0) return el;
    }

    if (page.url().includes("/apply")) {
      const mainLoc = page.locator("main").first();
      if (await mainLoc.isVisible().catch(() => false)) {
        return mainLoc;
      }
    }

    await page.waitForTimeout(250);
  }

  throw new Error(
    "Modal ou página de formulário do Easy Apply não ficou visível após o clique."
  );
}

async function obterAssinaturaEtapa(container: Locator): Promise<string> {
  const texto = await container
    .evaluate((el) => {
      const cabecalhos = Array.from(
        el.querySelectorAll("h1, h2, h3, [role='heading'], p, span")
      )
        .map((n) => (n as HTMLElement).innerText?.trim() ?? "")
        .filter((t) =>
          /\d+\s*(de|of)\s*\d+|contact info|informações de contato|currículo|resume|work experience|experiência|editar experiência|edit experience|additional|perguntas|avaliar|revisar|review/i.test(
            t
          )
        )
        .slice(0, 4);
      const qtdInputs = el.querySelectorAll("input, select, textarea").length;
      return `${cabecalhos.join("|")}#${qtdInputs}`;
    })
    .catch(() => "");
  return texto;
}

async function preencherInputComSuporteTypeahead(
  page: Page,
  locator: Locator,
  label: string,
  valor: string
): Promise<void> {
  const ehCampoLocalizacao =
    /\b(city|cidade|location|localização|localidade)\b/i.test(label) ||
    (await locator.getAttribute("aria-autocomplete")) !== null ||
    ((await locator.getAttribute("role")) ?? "") === "combobox";

  if (!ehCampoLocalizacao) {
    await locator.fill(valor);
    await locator.press("Tab").catch(() => {});
    return;
  }

  await locator.scrollIntoViewIfNeeded().catch(() => {});
  await locator.click({ timeout: 3000 });
  await locator.fill("");

  const termoBusca = valor.split(",")[0]?.trim() || valor;
  await locator.pressSequentially(termoBusca, { delay: 65 });
  await page.waitForTimeout(950);

  const seletoresOpcoes =
    '[role="listbox"] [role="option"], [role="option"], .basic-typeahead__selectable, .search-typeahead-v2__hit';
  const opcoes = page.locator(seletoresOpcoes);
  const totalOpcoes = await opcoes.count();

  const candidatasVisiveis: Array<{ loc: Locator; texto: string }> = [];
  for (let i = 0; i < totalOpcoes; i++) {
    const op = opcoes.nth(i);
    if (!(await op.isVisible().catch(() => false))) continue;
    const txt = (await op.innerText().catch(() => ""))
      .replace(/\s+/g, " ")
      .trim();
    if (!txt) continue;
    if (REGEX_CIRILICO.test(txt)) continue;
    candidatasVisiveis.push({ loc: op, texto: txt });
  }

  if (candidatasVisiveis.length > 0) {
    const melhor =
      candidatasVisiveis.find((c) => /brasil|brazil/i.test(c.texto)) ??
      candidatasVisiveis[0];

    await melhor.loc.click({ timeout: 3000 });
    await page.waitForTimeout(450);
    console.log(
      `  [Autocomplete] Selecionada opção "${melhor.texto}" para "${label}".`
    );
    return;
  }

  await locator.press("Tab").catch(() => {});
  await page.waitForTimeout(200);
}

async function clicarBotaoSalvarSubformularioSeExistir(
  page: Page,
  container: Locator
): Promise<boolean> {
  const candidatos = container.locator('button, [role="button"]');
  const total = await candidatos.count();

  for (let i = 0; i < total; i++) {
    const btn = candidatos.nth(i);
    if (!(await btn.isVisible().catch(() => false))) continue;
    if (await btn.isDisabled().catch(() => false)) continue;

    const texto = (await btn.innerText().catch(() => "")).trim();
    const aria = ((await btn.getAttribute("aria-label")) ?? "").trim();

    if (/^(save|salvar)$/i.test(texto) && !/vaga|job/i.test(aria)) {
      await btn.scrollIntoViewIfNeeded().catch(() => {});
      await btn.click({ timeout: 4000 });
      await page.waitForTimeout(900);
      console.log(
        `  [Subformulário] Clicado em "${texto}" para salvar o item editado.`
      );
      return true;
    }
  }

  return false;
}

async function clicarExcluirDentroDeSubformularioAberto(
  page: Page,
  container: Locator
): Promise<boolean> {
  const candidatos = container.locator('button, [role="button"]');
  const total = await candidatos.count();

  for (let i = 0; i < total; i++) {
    const btn = candidatos.nth(i);
    if (!(await btn.isVisible().catch(() => false))) continue;

    const texto = (await btn.innerText().catch(() => "")).trim();
    const aria = ((await btn.getAttribute("aria-label")) ?? "").trim();

    if (
      /^(excluir|excluir experiência|remover|remover experiência|delete|delete experience|remove)$/i.test(
        texto
      ) ||
      /excluir experiência|delete experience|remove experience/i.test(aria)
    ) {
      await btn.scrollIntoViewIfNeeded().catch(() => {});
      await btn.click({ timeout: 4000 });
      await page.waitForTimeout(600);

      const botoesConfirm = page.locator('button, [role="button"]');
      const qtdConfirm = await botoesConfirm.count();
      for (let j = 0; j < qtdConfirm; j++) {
        const cBtn = botoesConfirm.nth(j);
        if (!(await cBtn.isVisible().catch(() => false))) continue;
        const cTxt = (await cBtn.innerText().catch(() => "")).trim();
        if (/^(excluir|delete|remover|confirmar|sim|yes)$/i.test(cTxt)) {
          await cBtn.click({ timeout: 3000 }).catch(() => {});
          await page.waitForTimeout(600);
          break;
        }
      }

      return true;
    }
  }

  return false;
}

async function manterApenasQuatroExperienciasMaisRecentes(
  page: Page,
  container: Locator
): Promise<void> {
  const textoContainer = await container.innerText().catch(() => "");
  if (
    !/work experiences?|experiências?\s+profissiona(l|is)|editar experiência|edit experience/i.test(
      textoContainer
    )
  ) {
    return;
  }

  // Sem funções internas nomeadas dentro de .evaluate (evita __name do esbuild/tsx)
  const estadoInicial = await container.evaluate(
    (modalEl, maxRecentes) => {
      const todos = Array.from(
        modalEl.querySelectorAll("div, section, li")
      ) as HTMLElement[];

      const candidatosResumo = todos.filter((el) => {
        if (el.querySelectorAll("input, textarea, select").length > 0) {
          return false;
        }
        const t = el.innerText || "";
        if (
          !/(your title|seu cargo|cargo)/i.test(t) ||
          !/(company|empresa)/i.test(t)
        ) {
          return false;
        }
        return Array.from(el.querySelectorAll("button")).some((b) => {
          const bt = (b.innerText || "").trim();
          const aria = (b.getAttribute("aria-label") || "").toLowerCase();
          return (
            /edit|editar/i.test(aria) ||
            (bt === "" && b.querySelector("svg") !== null)
          );
        });
      });

      const conjuntoResumo = new Set(candidatosResumo);
      const cardsFolha = candidatosResumo.filter(
        (el) =>
          !Array.from(el.querySelectorAll("div, section, li")).some((filho) =>
            conjuntoResumo.has(filho as HTMLElement)
          )
      );

      const inputAberto = modalEl.querySelector(
        'input[type="text"], textarea'
      ) as HTMLElement | null;

      if (!inputAberto) {
        return {
          temSubformAbertoExcedente: false,
          qtdCardsResumo: cardsFolha.length,
        };
      }

      let cardsAntesDoSubform = 0;
      for (const card of cardsFolha) {
        const pos = card.compareDocumentPosition(inputAberto);
        if (pos & Node.DOCUMENT_POSITION_FOLLOWING) {
          cardsAntesDoSubform++;
        }
      }

      return {
        temSubformAbertoExcedente: cardsAntesDoSubform >= maxRecentes,
        qtdCardsResumo: cardsFolha.length,
      };
    },
    MAX_EXPERIENCIAS_RECENTES
  );

  if (estadoInicial.temSubformAbertoExcedente) {
    const excluiuAberto = await clicarExcluirDentroDeSubformularioAberto(
      page,
      container
    );
    if (excluiuAberto) {
      console.log(
        `  [Work experience] Removida experiência antiga aberta além das ${MAX_EXPERIENCIAS_RECENTES} mais recentes.`
      );
    }
  }

  for (let iter = 0; iter < 12; iter++) {
    const infoExcedente = await container.evaluate(
      (modalEl, maxRecentes) => {
        modalEl
          .querySelectorAll("[data-prune-exp-edit], [data-prune-exp-del]")
          .forEach((n) => {
            n.removeAttribute("data-prune-exp-edit");
            n.removeAttribute("data-prune-exp-del");
          });

        const todos = Array.from(
          modalEl.querySelectorAll("div, section, li")
        ) as HTMLElement[];

        const candidatosResumo = todos.filter((el) => {
          if (el.querySelectorAll("input, textarea, select").length > 0) {
            return false;
          }
          const t = el.innerText || "";
          if (
            !/(your title|seu cargo|cargo)/i.test(t) ||
            !/(company|empresa)/i.test(t)
          ) {
            return false;
          }
          return Array.from(el.querySelectorAll("button")).some((b) => {
            const bt = (b.innerText || "").trim();
            const aria = (b.getAttribute("aria-label") || "").toLowerCase();
            return (
              /edit|editar|delete|excluir|remover/i.test(aria) ||
              (bt === "" && b.querySelector("svg") !== null)
            );
          });
        });

        const conjuntoResumo = new Set(candidatosResumo);
        const cardsFolha = candidatosResumo.filter(
          (el) =>
            !Array.from(el.querySelectorAll("div, section, li")).some((filho) =>
              conjuntoResumo.has(filho as HTMLElement)
            )
        );

        if (cardsFolha.length <= maxRecentes) {
          return {
            total: cardsFolha.length,
            marcou: "nenhum" as const,
            resumo: "",
          };
        }

        const cardAntigo = cardsFolha[cardsFolha.length - 1];
        const resumo = (cardAntigo.innerText || "")
          .split("\n")
          .map((l) => l.trim())
          .filter(Boolean)
          .slice(0, 4)
          .join(" | ");

        const botoes = Array.from(cardAntigo.querySelectorAll("button"));
        const btnDelDireto = botoes.find((b) =>
          /delete|excluir|remover|remove/i.test(
            (b.getAttribute("aria-label") || "") + " " + (b.innerText || "")
          )
        );

        if (btnDelDireto) {
          btnDelDireto.setAttribute("data-prune-exp-del", "true");
          return {
            total: cardsFolha.length,
            marcou: "delete" as const,
            resumo,
          };
        }

        const btnEdit = botoes.find((b) => {
          const bt = (b.innerText || "").trim();
          const aria = (b.getAttribute("aria-label") || "").toLowerCase();
          return (
            /edit|editar/i.test(aria) ||
            (bt === "" && b.querySelector("svg") !== null)
          );
        });

        if (btnEdit) {
          btnEdit.setAttribute("data-prune-exp-edit", "true");
          return { total: cardsFolha.length, marcou: "edit" as const, resumo };
        }

        return {
          total: cardsFolha.length,
          marcou: "nenhum" as const,
          resumo,
        };
      },
      MAX_EXPERIENCIAS_RECENTES
    );

    if (
      infoExcedente.total <= MAX_EXPERIENCIAS_RECENTES ||
      infoExcedente.marcou === "nenhum"
    ) {
      break;
    }

    if (infoExcedente.marcou === "delete") {
      const btnDel = container.locator("[data-prune-exp-del='true']").first();
      await btnDel.scrollIntoViewIfNeeded().catch(() => {});
      await btnDel.click({ timeout: 4000 });
      await page.waitForTimeout(700);
      console.log(
        `  [Work experience] Removida experiência antiga (${infoExcedente.total} -> ${
          infoExcedente.total - 1
        }): ${infoExcedente.resumo}`
      );
      continue;
    }

    const btnEdit = container.locator("[data-prune-exp-edit='true']").first();
    await btnEdit.scrollIntoViewIfNeeded().catch(() => {});
    await btnEdit.click({ timeout: 4000 });
    await page.waitForTimeout(750);

    const excluiu = await clicarExcluirDentroDeSubformularioAberto(
      page,
      container
    );
    if (excluiu) {
      console.log(
        `  [Work experience] Removida experiência antiga (${infoExcedente.total} -> ${
          infoExcedente.total - 1
        }): ${infoExcedente.resumo}`
      );
    } else {
      const btnCancelar = await localizarBotaoPorPadrao(
        container,
        /^(cancelar|cancel)$/i
      );
      if (btnCancelar) {
        await btnCancelar.click({ timeout: 3000 }).catch(() => {});
        await page.waitForTimeout(500);
      }
      break;
    }
  }
}

async function corrigirCardsComCidadeCirilica(
  page: Page,
  container: Locator
): Promise<void> {
  for (let tentativa = 0; tentativa < 6; tentativa++) {
    const textoModal = await container.innerText().catch(() => "");
    if (!REGEX_CIRILICO.test(textoModal)) {
      return;
    }

    const dadosCard = await container.evaluate((modalEl) => {
      const regexCir = /[\u0400-\u04FF]/;
      const todosElementos = Array.from(
        modalEl.querySelectorAll("div, section, li")
      );

      let melhorCard: HTMLElement | null = null;
      let menorTamanho = Infinity;

      for (const el of todosElementos) {
        const htmlEl = el as HTMLElement;
        if (htmlEl.querySelectorAll("input, textarea").length > 0) continue;
        const txt = htmlEl.innerText || "";
        if (!regexCir.test(txt)) continue;

        const botoes = Array.from(htmlEl.querySelectorAll("button")).filter(
          (b) => {
            const t = (b.innerText || "").trim();
            const aria = (b.getAttribute("aria-label") || "").toLowerCase();
            if (
              /fechar|close|dismiss|avançar|next|voltar|back|review|revisar/i.test(
                t + " " + aria
              )
            ) {
              return false;
            }
            return (
              /edit|editar/i.test(aria) ||
              (t === "" && b.querySelector("svg") !== null)
            );
          }
        );

        if (botoes.length > 0 && txt.length < menorTamanho) {
          menorTamanho = txt.length;
          melhorCard = htmlEl;
        }
      }

      if (!melhorCard) return null;

      const botaoEdit = Array.from(melhorCard.querySelectorAll("button")).find(
        (b) => {
          const t = (b.innerText || "").trim();
          const aria = (b.getAttribute("aria-label") || "").toLowerCase();
          if (
            /fechar|close|dismiss|avançar|next|voltar|back|review|revisar/i.test(
              t + " " + aria
            )
          ) {
            return false;
          }
          return (
            /edit|editar/i.test(aria) ||
            (t === "" && b.querySelector("svg") !== null)
          );
        }
      );

      if (!botaoEdit) return null;

      modalEl
        .querySelectorAll("[data-fix-cyrillic-btn]")
        .forEach((n) => n.removeAttribute("data-fix-cyrillic-btn"));
      botaoEdit.setAttribute("data-fix-cyrillic-btn", "true");

      return { textoCard: melhorCard.innerText };
    });

    if (!dadosCard) {
      return;
    }

    const cidadeCorreta = resolverCidadeLatinaParaTexto(dadosCard.textoCard);
    console.log(
      `  [Correção Cirílico] Detectada cidade em cirílico no card — corrigindo para "${cidadeCorreta}"...`
    );

    const btnEditar = container.locator("[data-fix-cyrillic-btn='true']").first();
    if ((await btnEditar.count()) === 0) return;

    await btnEditar.scrollIntoViewIfNeeded().catch(() => {});
    await btnEditar.click({ timeout: 4000 });
    await page.waitForTimeout(800);

    const inputs = container.locator(
      'input[type="text"], input:not([type]), input[role="combobox"]'
    );
    const qtdInputs = await inputs.count();
    let corrigiuInput = false;

    for (let i = 0; i < qtdInputs; i++) {
      const inp = inputs.nth(i);
      if (!(await inp.isVisible().catch(() => false))) continue;

      const valorAtual = await inp.inputValue().catch(() => "");
      const labelInput = await inp.evaluate((node) => {
        const id = node.id;
        if (id) {
          const lbl = document.querySelector(`label[for="${CSS.escape(id)}"]`);
          if (lbl) return (lbl as HTMLElement).innerText;
        }
        const wrapperLbl =
          node.parentElement?.querySelector("label") ??
          node.parentElement?.parentElement?.querySelector("label");
        return wrapperLbl
          ? (wrapperLbl as HTMLElement).innerText
          : node.getAttribute("aria-label") || "";
      });

      if (
        REGEX_CIRILICO.test(valorAtual) ||
        /\b(city|cidade|location|local)\b/i.test(labelInput)
      ) {
        await preencherInputComSuporteTypeahead(
          page,
          inp,
          labelInput || "City",
          cidadeCorreta
        );
        corrigiuInput = true;
        break;
      }
    }

    if (!corrigiuInput) {
      return;
    }

    const temMaisPendentes = await container
      .evaluate((modalEl) => {
        const padraoPh =
          /^(|select an option|selecione uma opção|selecione|choose|--|mês|mes|month|ano|year)$/i;
        const selects = Array.from(
          modalEl.querySelectorAll("select")
        ) as HTMLSelectElement[];
        if (
          selects.some((s) =>
            padraoPh.test(s.selectedOptions[0]?.text?.trim() ?? "")
          )
        ) {
          return true;
        }
        const combos = Array.from(
          modalEl.querySelectorAll(
            'button[role="combobox"], div[role="combobox"]'
          )
        ) as HTMLElement[];
        if (combos.some((c) => padraoPh.test(c.innerText.trim()))) {
          return true;
        }
        return false;
      })
      .catch(() => false);

    if (!temMaisPendentes) {
      await clicarBotaoSalvarSubformularioSeExistir(page, container);
    } else {
      break;
    }
  }
}

async function obterContextoSubformularioExperiencia(
  container: Locator
): Promise<{ prefixo: string; empresaAtual: string; cargoAtual: string }> {
  const ctx = await container
    .evaluate((modalEl) => {
      const inputs = Array.from(
        modalEl.querySelectorAll('input[type="text"], input:not([type])')
      ) as HTMLInputElement[];

      let cargo = "";
      let empresa = "";

      for (const inp of inputs) {
        const id = inp.id;
        let lbl = "";
        if (id) {
          lbl =
            (
              document.querySelector(
                `label[for="${CSS.escape(id)}"]`
              ) as HTMLElement | null
            )?.innerText ?? "";
        }
        if (!lbl) {
          lbl =
            (
              inp.parentElement?.querySelector("label") ??
              inp.parentElement?.parentElement?.querySelector("label")
            )?.innerText ??
            inp.getAttribute("aria-label") ??
            "";
        }
        lbl = lbl.trim();
        if (/(your title|seu cargo|cargo|title)/i.test(lbl) && inp.value.trim()) {
          cargo = inp.value.trim();
        } else if (/(company|empresa)/i.test(lbl) && inp.value.trim()) {
          empresa = inp.value.trim();
        }
      }

      return { cargo, empresa };
    })
    .catch(() => ({ cargo: "", empresa: "" }));

  if (ctx.cargo || ctx.empresa) {
    return {
      prefixo: `[Experiência em edição: Cargo="${ctx.cargo}" | Empresa="${ctx.empresa}"] `,
      empresaAtual: ctx.empresa,
      cargoAtual: ctx.cargo,
    };
  }

  return { prefixo: "", empresaAtual: "", cargoAtual: "" };
}

async function marcarTrabalhoAtualmenteSeAplicavel(
  page: Page,
  container: Locator,
  empresaAtual: string,
  curriculoGeradoMd: string
): Promise<void> {
  if (!empresaAtual || !curriculoGeradoMd) return;

  const linhas = curriculoGeradoMd.split("\n");
  const linhaEmpresa = linhas.find(
    (l) =>
      l.toLowerCase().includes(empresaAtual.toLowerCase()) &&
      /\b(present|presente|atual|current)\b/i.test(l)
  );
  if (!linhaEmpresa) return;

  const checkboxes = container.locator('input[type="checkbox"]');
  const qtd = await checkboxes.count();
  for (let i = 0; i < qtd; i++) {
    const cb = checkboxes.nth(i);
    if (await cb.isChecked().catch(() => false)) continue;

    const labelCb = await cb.evaluate((node) => {
      const id = node.id;
      if (id) {
        const lbl = document.querySelector(`label[for="${CSS.escape(id)}"]`);
        if (lbl) return (lbl as HTMLElement).innerText.trim();
      }
      return node.closest("label")?.innerText?.trim() ?? "";
    });

    if (/currently work|trabalho atualmente/i.test(labelCb)) {
      const id = await cb.getAttribute("id");
      if (id) {
        await container
          .locator(`label[for="${id}"]`)
          .first()
          .click({ timeout: 3000 })
          .catch(async () => {
            await cb.check({ force: true });
          });
      } else {
        await cb.check({ force: true }).catch(() => {});
      }
      await page.waitForTimeout(400);
      console.log(
        `  [Auto] Marcado "${labelCb}" para a experiência atual (${empresaAtual}).`
      );
      return;
    }
  }
}

async function rolarModalAteOFim(container: Locator, page: Page): Promise<void> {
  await container
    .evaluate((modalEl) => {
      modalEl.scrollTop = modalEl.scrollHeight;
      const filhos = Array.from(modalEl.querySelectorAll("div, section")) as HTMLElement[];
      for (const f of filhos) {
        if (f.scrollHeight > f.clientHeight + 20) {
          f.scrollTop = f.scrollHeight;
        }
      }
    })
    .catch(() => {});
  await page.waitForTimeout(350);
}

async function garantirSelecaoDoCurriculoEnviado(
  container: Locator,
  nomeArquivoPdf: string
): Promise<void> {
  // Garante que o radio card correspondente ao curriculo.pdf recém-enviado esteja selecionado (e não um arquivo antigo da lista!)
  await container
    .evaluate((modalEl, nomeAlvo) => {
      const alvoLower = nomeAlvo.toLowerCase();
      const labels = Array.from(
        modalEl.querySelectorAll("label, [role='radio'], div")
      ) as HTMLElement[];

      for (const el of labels) {
        const txt = (el.innerText || "").toLowerCase();
        if (!txt.includes(alvoLower)) continue;

        const radio = el.querySelector(
          'input[type="radio"]'
        ) as HTMLInputElement | null;
        if (radio && !radio.checked) {
          radio.click();
          return;
        }
        if (
          el.getAttribute("role") === "radio" &&
          el.getAttribute("aria-checked") !== "true"
        ) {
          el.click();
          return;
        }
      }
    }, nomeArquivoPdf)
    .catch(() => {});
}

async function anexarCurriculoObrigatorioDoDrive(
  page: Page,
  container: Locator,
  caminhoPdf: string,
  jaAnexado: boolean
): Promise<boolean> {
  if (jaAnexado) return true;

  const textoEtapa = await container.innerText().catch(() => "");
  const ehEtapaCurriculo =
    /\b(resume|currículo|curriculo)\*?\b/i.test(textoEtapa) &&
    (/selecione ou carregue|select or upload|doc,\s*docx\s*(ou|or)\s*pdf|carregar currículo|upload resume/i.test(
      textoEtapa
    ) ||
      (await container.locator('input[type="file"]').count()) > 0);

  if (!ehEtapaCurriculo) {
    // Verifica mesmo assim caso exista um input[type="file"] direto em modal de página única
    const inputsDiretos = container.locator('input[type="file"]');
    if ((await inputsDiretos.count()) === 0) {
      return false;
    }
  }

  // Rola até o fim da lista de currículos antigos para revelar o botão "Carregar currículo" / "Upload resume"
  await rolarModalAteOFim(container, page);

  const nomePdf = path.basename(caminhoPdf);

  // Estratégia 1: Clicar no botão/label "Carregar currículo" / "Upload resume" interceptando o filechooser nativo
  const seletoresBotaoUpload = container.locator(
    'button, label, [role="button"], span'
  );
  const totalCandidatos = await seletoresBotaoUpload.count();

  for (let i = 0; i < totalCandidatos; i++) {
    const el = seletoresBotaoUpload.nth(i);
    if (!(await el.isVisible().catch(() => false))) continue;

    const txt = (await el.innerText().catch(() => "")).trim();
    const aria = ((await el.getAttribute("aria-label")) ?? "").trim();

    if (
      /^(carregar currículo|carregar curriculo|upload resume|fazer upload do currículo|carregar|upload)$/i.test(
        txt
      ) ||
      /carregar currículo|carregar curriculo|upload resume/i.test(aria)
    ) {
      await el.scrollIntoViewIfNeeded().catch(() => {});

      const fileChooserPromise = page
        .waitForEvent("filechooser", { timeout: 5000 })
        .catch(() => null);

      await el.click({ timeout: 4000 }).catch(() => {});
      const fileChooser = await fileChooserPromise;

      if (fileChooser) {
        await fileChooser.setFiles(caminhoPdf);
        await page.waitForTimeout(2200);
        await garantirSelecaoDoCurriculoEnviado(container, nomePdf);
        console.log(
          `  [Upload Drive -> LinkedIn] Currículo anexado via botão de upload: ${nomePdf}`
        );
        return true;
      }
    }
  }

  // Estratégia 2: Input[type="file"] presente no container ou na página
  for (const escopo of [container, page]) {
    const inputsArquivo = escopo.locator('input[type="file"]');
    const total = await inputsArquivo.count();
    for (let i = 0; i < total; i++) {
      const inputEl = inputsArquivo.nth(i);
      const idAttr = ((await inputEl.getAttribute("id")) ?? "").toLowerCase();
      const ariaAttr = (
        (await inputEl.getAttribute("aria-label")) ?? ""
      ).toLowerCase();

      if (/cover|carta/i.test(idAttr) || /cover|carta/i.test(ariaAttr)) {
        continue;
      }

      await inputEl.setInputFiles(caminhoPdf);
      await page.waitForTimeout(2200);
      await garantirSelecaoDoCurriculoEnviado(container, nomePdf);
      console.log(
        `  [Upload Drive -> LinkedIn] Currículo anexado via input file: ${nomePdf}`
      );
      return true;
    }
  }

  if (ehEtapaCurriculo) {
    throw new Error(
      `Etapa de Currículo detectada, mas não foi possível acionar o upload de "${nomePdf}" (evitando usar currículos antigos listados no LinkedIn).`
    );
  }

  return false;
}

function desambiguarLabelsDataDuplicados(
  campos: CampoMapeado[],
  prefixoSubform: string
): void {
  let contadorMes = 0;
  let contadorAno = 0;

  for (const item of campos) {
    const lblBase = item.pergunta.label;
    if (
      /\b(mês|mes|month)\b/i.test(lblBase) &&
      !/\b(from|to|início|fim|start|end)\b/i.test(lblBase)
    ) {
      contadorMes++;
      const periodo = contadorMes === 1 ? "From (Início)" : "To (Fim)";
      item.pergunta.label = `${prefixoSubform}${periodo} - Mês`;
    } else if (
      /\b(ano|year)\b/i.test(lblBase) &&
      !/\b(from|to|início|fim|start|end)\b/i.test(lblBase)
    ) {
      contadorAno++;
      const periodo = contadorAno === 1 ? "From (Início)" : "To (Fim)";
      item.pergunta.label = `${prefixoSubform}${periodo} - Ano`;
    } else if (
      prefixoSubform &&
      !item.pergunta.label.startsWith("[Experiência")
    ) {
      item.pergunta.label = `${prefixoSubform}${item.pergunta.label}`;
    }
  }
}

async function extrairCamposPendentesDaEtapa(
  page: Page,
  container: Locator,
  cartaApresentacaoTexto: string,
  curriculoGeradoMd: string
): Promise<CampoMapeado[]> {
  const { prefixo, empresaAtual } =
    await obterContextoSubformularioExperiencia(container);

  if (empresaAtual) {
    await marcarTrabalhoAtualmenteSeAplicavel(
      page,
      container,
      empresaAtual,
      curriculoGeradoMd
    );
  }

  const mapeados: CampoMapeado[] = [];
  let contadorCampo = 0;

  // 1. Inputs de texto / número / tel / email e textareas
  const controlesTexto = container.locator(
    'input[type="text"], input[type="number"], input[type="tel"], input[type="email"], input:not([type]), textarea'
  );
  const totalTexto = await controlesTexto.count();

  for (let i = 0; i < totalTexto; i++) {
    const el = controlesTexto.nth(i);
    if (!(await el.isVisible().catch(() => false))) continue;
    if (await el.isDisabled().catch(() => false)) continue;

    const tagNome = await el.evaluate((n) => n.tagName.toLowerCase());
    const roleAttr = (await el.getAttribute("role")) ?? "";
    if (roleAttr === "combobox" && tagNome !== "input") continue;

    const valorAtual = (await el.inputValue().catch(() => "")).trim();
    const invalido = (await el.getAttribute("aria-invalid")) === "true";

    if (valorAtual !== "" && !REGEX_CIRILICO.test(valorAtual) && !invalido) {
      continue;
    }

    const info = await el.evaluate((node) => {
      const tag = node.tagName.toLowerCase();
      const inputType = (node.getAttribute("type") || "text").toLowerCase();
      const id = node.id;
      let labelText = "";

      if (id) {
        const lbl = document.querySelector(`label[for="${CSS.escape(id)}"]`);
        if (lbl) labelText = (lbl as HTMLElement).innerText;
      }
      if (!labelText) {
        const labelledBy = node.getAttribute("aria-labelledby");
        if (labelledBy) {
          labelText = labelledBy
            .split(/\s+/)
            .map((refId) => document.getElementById(refId)?.innerText ?? "")
            .join(" ");
        }
      }
      if (!labelText) {
        const parentLbl = node.closest("label");
        if (parentLbl) labelText = parentLbl.innerText;
      }
      if (!labelText) {
        const wrapperLbl =
          node.parentElement?.querySelector("label") ??
          node.parentElement?.parentElement?.querySelector("label");
        if (wrapperLbl) labelText = (wrapperLbl as HTMLElement).innerText;
      }
      if (!labelText) {
        labelText =
          node.getAttribute("aria-label") ||
          node.getAttribute("placeholder") ||
          "";
      }

      const obrigatoria =
        node.hasAttribute("required") ||
        node.getAttribute("aria-required") === "true" ||
        node.getAttribute("aria-invalid") === "true" ||
        /\*/.test(labelText);

      return {
        tag,
        inputType,
        label: labelText.replace(/\s+/g, " ").trim(),
        obrigatoria,
      };
    });

    if (!info.label) continue;

    if (
      info.tag === "textarea" &&
      /carta de apresenta|cover letter/i.test(info.label) &&
      cartaApresentacaoTexto
    ) {
      await el.fill(cartaApresentacaoTexto);
      console.log(
        `  [Auto] Carta de apresentação preenchida no campo "${info.label}".`
      );
      continue;
    }

    if (REGEX_CIRILICO.test(valorAtual)) {
      const cidadeDeterministica = resolverCidadeLatinaParaTexto(
        `${valorAtual} ${empresaAtual}`
      );
      await preencherInputComSuporteTypeahead(
        page,
        el,
        info.label,
        cidadeDeterministica
      );
      continue;
    }

    let tipo: TipoCampoFormulario = "text";
    if (info.tag === "textarea") {
      tipo = "textarea";
    } else if (info.inputType === "number") {
      tipo = "number";
    }

    const campoId = `campo_${++contadorCampo}`;
    mapeados.push({
      locator: el,
      pergunta: {
        id: campoId,
        label: info.label,
        tipo,
        obrigatoria: info.obrigatoria,
      },
    });
  }

  // 2. Selects HTML nativos
  const selects = container.locator("select");
  const totalSelects = await selects.count();

  for (let i = 0; i < totalSelects; i++) {
    const sel = selects.nth(i);
    if (!(await sel.isVisible().catch(() => false))) continue;
    if (await sel.isDisabled().catch(() => false)) continue;

    const dadosSelect = await sel.evaluate((node) => {
      const selectEl = node as HTMLSelectElement;
      const valorAtual = selectEl.value;
      const textoSelecionado = selectEl.selectedOptions[0]?.text?.trim() ?? "";

      const padraoPlaceholder =
        /^(|select an option|selecione uma opção|selecione|choose|--|mês|mes|month|ano|year|dia|day)$/i;

      const id = selectEl.id;
      let labelText = "";
      if (id) {
        const lbl = document.querySelector(`label[for="${CSS.escape(id)}"]`);
        if (lbl) labelText = (lbl as HTMLElement).innerText;
      }
      if (!labelText) {
        const labelledBy = selectEl.getAttribute("aria-labelledby");
        if (labelledBy) {
          labelText = labelledBy
            .split(/\s+/)
            .map((refId) => document.getElementById(refId)?.innerText ?? "")
            .join(" ");
        }
      }
      if (!labelText) {
        const fieldsetLegend = selectEl
          .closest("fieldset")
          ?.querySelector("legend");
        const wrapperLbl =
          selectEl.parentElement?.querySelector("label") ??
          selectEl.parentElement?.parentElement?.querySelector("label");
        const partes = [
          fieldsetLegend ? (fieldsetLegend as HTMLElement).innerText : "",
          wrapperLbl ? (wrapperLbl as HTMLElement).innerText : "",
          textoSelecionado && padraoPlaceholder.test(textoSelecionado)
            ? textoSelecionado
            : "",
        ].filter(Boolean);
        labelText = partes.join(" - ");
      }
      if (!labelText) {
        labelText =
          selectEl.getAttribute("aria-label") || textoSelecionado || "";
      }

      const opcoes = Array.from(selectEl.options)
        .map((o) => ({ valor: o.value, texto: o.text.trim() }))
        .filter((o) => Boolean(o.texto) && !padraoPlaceholder.test(o.texto));

      const invalido = selectEl.getAttribute("aria-invalid") === "true";
      const jaPreenchido =
        !invalido &&
        Boolean(valorAtual) &&
        Boolean(textoSelecionado) &&
        !padraoPlaceholder.test(textoSelecionado);

      const obrigatoria =
        selectEl.hasAttribute("required") ||
        selectEl.getAttribute("aria-required") === "true" ||
        invalido ||
        /\*/.test(labelText);

      return {
        jaPreenchido,
        label: labelText.replace(/\s+/g, " ").trim(),
        opcoes: opcoes.map((o) => o.texto),
        obrigatoria,
      };
    });

    if (
      dadosSelect.jaPreenchido ||
      !dadosSelect.label ||
      dadosSelect.opcoes.length === 0
    ) {
      continue;
    }

    const campoId = `campo_${++contadorCampo}`;
    mapeados.push({
      locator: sel,
      subtipo: "native-select",
      pergunta: {
        id: campoId,
        label: dadosSelect.label,
        tipo: "select",
        obrigatoria: dadosSelect.obrigatoria,
        opcoes: dadosSelect.opcoes,
      },
    });
  }

  // 3. Comboboxes customizados
  const comboboxes = container.locator(
    'button[role="combobox"], div[role="combobox"]'
  );
  const totalCombos = await comboboxes.count();

  for (let i = 0; i < totalCombos; i++) {
    const combo = comboboxes.nth(i);
    if (!(await combo.isVisible().catch(() => false))) continue;
    if (await combo.isDisabled().catch(() => false)) continue;

    const infoCombo = await combo.evaluate((node) => {
      const textoAtual = (node as HTMLElement).innerText
        .replace(/\s+/g, " ")
        .trim();
      const padraoVazio =
        /^(|select an option|selecione uma opção|selecione|choose|--|mês|mes|month|ano|year|dia|day)$/i;
      const invalido = node.getAttribute("aria-invalid") === "true";
      const jaPreenchido = !invalido && !padraoVazio.test(textoAtual);

      let labelText = "";
      const id = node.id;
      if (id) {
        const lbl = document.querySelector(`label[for="${CSS.escape(id)}"]`);
        if (lbl) labelText = (lbl as HTMLElement).innerText;
      }
      if (!labelText) {
        const labelledBy = node.getAttribute("aria-labelledby");
        if (labelledBy) {
          labelText = labelledBy
            .split(/\s+/)
            .map((refId) => document.getElementById(refId)?.innerText ?? "")
            .join(" ");
        }
      }
      if (!labelText) {
        const wrapperLbl =
          node.parentElement?.querySelector("label") ??
          node.parentElement?.parentElement?.querySelector("label");
        if (wrapperLbl) labelText = (wrapperLbl as HTMLElement).innerText;
      }
      if (!labelText) {
        labelText = node.getAttribute("aria-label") || "";
      }
      if (
        /^(mês|mes|month|ano|year)$/i.test(textoAtual) &&
        !new RegExp(textoAtual, "i").test(labelText)
      ) {
        labelText = labelText ? `${labelText} - ${textoAtual}` : textoAtual;
      }

      const obrigatoria =
        invalido ||
        node.getAttribute("aria-required") === "true" ||
        /\*/.test(labelText);

      return {
        jaPreenchido,
        label: labelText.replace(/\s+/g, " ").trim(),
        obrigatoria,
      };
    });

    if (infoCombo.jaPreenchido || !infoCombo.label) continue;

    await combo.scrollIntoViewIfNeeded().catch(() => {});
    await combo.click({ timeout: 3000 }).catch(() => {});
    await page.waitForTimeout(300);

    const opcoesLoc = page.locator(
      '[role="listbox"] [role="option"], [role="option"]'
    );
    const qtdOpcoes = await opcoesLoc.count();
    const opcoesTexto: string[] = [];

    for (let j = 0; j < qtdOpcoes; j++) {
      const op = opcoesLoc.nth(j);
      if (!(await op.isVisible().catch(() => false))) continue;
      const t = (await op.innerText().catch(() => "")).trim();
      if (
        t &&
        !/^(select an option|selecione uma opção|selecione|choose|--|mês|mes|month|ano|year|dia|day)$/i.test(
          t
        )
      ) {
        opcoesTexto.push(t);
      }
    }

    await page.keyboard.press("Escape").catch(() => {});
    await page.waitForTimeout(150);

    if (opcoesTexto.length === 0) continue;

    const campoId = `campo_${++contadorCampo}`;
    mapeados.push({
      locator: combo,
      subtipo: "combobox",
      pergunta: {
        id: campoId,
        label: infoCombo.label,
        tipo: "select",
        obrigatoria: infoCombo.obrigatoria,
        opcoes: opcoesTexto,
      },
    });
  }

  // 4. Grupos de radio buttons — ignora a etapa de seleção de currículos antigos!
  const textoGeralEtapa = await container.innerText().catch(() => "");
  const ehTelaSelecaoResume =
    /\b(resume|currículo|curriculo)\*?\b/i.test(textoGeralEtapa) &&
    /selecione ou carregue|select or upload|doc,\s*docx\s*(ou|or)\s*pdf/i.test(
      textoGeralEtapa
    );

  if (!ehTelaSelecaoResume) {
    const gruposRadio = container.locator('fieldset, [role="radiogroup"]');
    const totalGrupos = await gruposRadio.count();

    for (let i = 0; i < totalGrupos; i++) {
      const grupoLoc = gruposRadio.nth(i);
      if (!(await grupoLoc.isVisible().catch(() => false))) continue;

      const dadosRadio = await grupoLoc.evaluate((node) => {
        const radiosNativos = Array.from(
          node.querySelectorAll('input[type="radio"]')
        ) as HTMLInputElement[];

        if (radiosNativos.length > 0) {
          if (radiosNativos.some((r) => r.checked)) return null;

          let labelGrupo = "";
          const legend = node.querySelector(
            "legend, span[data-test-form-builder-radio-button-form-component__title]"
          );
          if (legend) {
            labelGrupo = (legend as HTMLElement).innerText;
          }
          if (!labelGrupo) {
            const labelledBy = node.getAttribute("aria-labelledby");
            if (labelledBy) {
              labelGrupo = labelledBy
                .split(/\s+/)
                .map((refId) => document.getElementById(refId)?.innerText ?? "")
                .join(" ");
            }
          }

          const opcoes = radiosNativos
            .map((r) => {
              if (r.id) {
                const lbl = node.querySelector(
                  `label[for="${CSS.escape(r.id)}"]`
                );
                if (lbl) return (lbl as HTMLElement).innerText.trim();
              }
              const parentLbl = r.closest("label");
              if (parentLbl) return parentLbl.innerText.trim();
              return r.value.trim();
            })
            .filter(Boolean);

          const obrigatoria =
            radiosNativos.some(
              (r) => r.required || r.getAttribute("aria-required") === "true"
            ) || /\*/.test(labelGrupo);

          return {
            label: labelGrupo.replace(/\s+/g, " ").trim(),
            opcoes,
            obrigatoria,
          };
        }

        const radiosAria = Array.from(node.querySelectorAll('[role="radio"]'));
        if (radiosAria.length === 0) return null;
        if (
          radiosAria.some((r) => r.getAttribute("aria-checked") === "true")
        ) {
          return null;
        }

        let labelGrupo = "";
        const labelledBy = node.getAttribute("aria-labelledby");
        if (labelledBy) {
          labelGrupo = labelledBy
            .split(/\s+/)
            .map((refId) => document.getElementById(refId)?.innerText ?? "")
            .join(" ");
        }
        if (!labelGrupo) {
          labelGrupo = node.getAttribute("aria-label") || "";
        }

        const opcoes = radiosAria
          .map((r) => (r as HTMLElement).innerText.trim())
          .filter(Boolean);

        return {
          label: labelGrupo.replace(/\s+/g, " ").trim(),
          opcoes,
          obrigatoria:
            node.getAttribute("aria-required") === "true" ||
            /\*/.test(labelGrupo),
        };
      });

      if (!dadosRadio || !dadosRadio.label || dadosRadio.opcoes.length === 0) {
        continue;
      }

      const campoId = `campo_${++contadorCampo}`;
      mapeados.push({
        locator: grupoLoc,
        pergunta: {
          id: campoId,
          label: dadosRadio.label,
          tipo: "radio",
          obrigatoria: dadosRadio.obrigatoria,
          opcoes: dadosRadio.opcoes,
        },
      });
    }
  }

  desambiguarLabelsDataDuplicados(mapeados, prefixo);
  return mapeados;
}

async function aplicarRespostasNosCampos(
  page: Page,
  campos: CampoMapeado[],
  vaga: VagaRow,
  curriculoGeradoMd: string
): Promise<boolean> {
  if (campos.length === 0) return false;

  console.log(
    `  [IA] Preenchendo ${campos.length} campo(s) pendente(s) com base no currículo gerado...`
  );

  const respostas = await responderPerguntasTriagem(
    {
      titulo: vaga.titulo,
      empresa: vaga.empresa,
      descricao: vaga.descricao,
      curriculoGeradoMd,
    },
    campos.map((c) => c.pergunta)
  );

  const mapaRespostas = new Map(respostas.map((r) => [r.id, r]));
  let algumPrecisaRevisao = false;

  for (const { pergunta, locator, subtipo } of campos) {
    const resp = mapaRespostas.get(pergunta.id);
    if (!resp) continue;

    if (resp.precisa_revisao || !resp.resposta.trim()) {
      algumPrecisaRevisao = true;
      console.warn(
        `  [REVISÃO HUMANA] "${pergunta.label}" -> resposta="${resp.resposta}" (${resp.justificativa})`
      );
    }

    const valor = resp.resposta.trim();
    if (!valor) continue;

    try {
      if (pergunta.tipo === "text") {
        await preencherInputComSuporteTypeahead(
          page,
          locator,
          pergunta.label,
          valor
        );
        console.log(`  [Preenchido] "${pergunta.label}" = "${valor}"`);
      } else if (pergunta.tipo === "number" || pergunta.tipo === "textarea") {
        await locator.fill(valor);
        await locator.press("Tab").catch(() => {});
        console.log(`  [Preenchido] "${pergunta.label}" = "${valor}"`);
      } else if (pergunta.tipo === "select" && subtipo === "combobox") {
        await locator.scrollIntoViewIfNeeded().catch(() => {});
        await locator.click({ timeout: 3000 });
        await page.waitForTimeout(300);

        const opcoesVisiveis = page.locator('[role="option"]');
        const qtd = await opcoesVisiveis.count();
        let clicou = false;

        for (let i = 0; i < qtd; i++) {
          const op = opcoesVisiveis.nth(i);
          if (!(await op.isVisible().catch(() => false))) continue;
          const txt = (await op.innerText().catch(() => "")).trim();
          if (txt.toLowerCase() === valor.toLowerCase()) {
            await op.click({ timeout: 3000 });
            clicou = true;
            console.log(`  [Selecionado] "${pergunta.label}" = "${txt}"`);
            break;
          }
        }

        if (!clicou) {
          await page.keyboard.press("Escape").catch(() => {});
          algumPrecisaRevisao = true;
        }
      } else if (pergunta.tipo === "select") {
        const selecionado = await locator
          .selectOption({ label: valor })
          .then(() => true)
          .catch(() => false);

        if (!selecionado && pergunta.opcoes) {
          const aproximada = pergunta.opcoes.find(
            (op) => op.toLowerCase() === valor.toLowerCase()
          );
          if (aproximada) {
            await locator.selectOption({ label: aproximada }).catch(() => {});
          }
        }
        console.log(`  [Selecionado] "${pergunta.label}" = "${valor}"`);
      } else if (pergunta.tipo === "radio") {
        const candidatosClique = locator.locator('label, [role="radio"]');
        const qtd = await candidatosClique.count();
        for (let i = 0; i < qtd; i++) {
          const item = candidatosClique.nth(i);
          const txt = (await item.innerText().catch(() => "")).trim();
          if (txt.toLowerCase() === valor.toLowerCase()) {
            await item.click({ timeout: 3000 });
            console.log(`  [Marcado] "${pergunta.label}" = "${txt}"`);
            break;
          }
        }
      }
    } catch (errCampo) {
      algumPrecisaRevisao = true;
      console.warn(
        `  ! Não foi possível preencher automaticamente "${pergunta.label}":`,
        errCampo instanceof Error ? errCampo.message : errCampo
      );
    }
  }

  return algumPrecisaRevisao;
}

async function localizarBotaoPorPadrao(
  container: Locator,
  padraoTextoOuAria: RegExp
): Promise<Locator | null> {
  const botoes = container.locator("button");
  const total = await botoes.count();

  for (let i = 0; i < total; i++) {
    const btn = botoes.nth(i);
    if (!(await btn.isVisible().catch(() => false))) continue;
    if (await btn.isDisabled().catch(() => false)) continue;

    const texto = (await btn.innerText().catch(() => "")).trim();
    const aria = ((await btn.getAttribute("aria-label")) ?? "").trim();
    if (padraoTextoOuAria.test(texto) || padraoTextoOuAria.test(aria)) {
      return btn;
    }
  }

  return null;
}

async function temErroValidacaoVisivel(container: Locator): Promise<boolean> {
  const erros = container.locator(
    '.artdeco-inline-feedback--error, .fb-dash-form-element__error-field, [aria-invalid="true"]'
  );
  const total = await erros.count();
  for (let i = 0; i < total; i++) {
    if (await erros.nth(i).isVisible().catch(() => false)) {
      return true;
    }
  }
  return false;
}

async function capturarESalvarScreenshotErro(
  page: Page | null,
  vaga: VagaRow,
  motivoErro: string
): Promise<void> {
  registrarResultadoAplicacao(vaga.id, "ERRO", motivoErro);
  console.error(`\n[Status -> ERRO] Motivo registrado no banco: ${motivoErro}`);

  if (!page || page.isClosed()) {
    return;
  }

  fs.mkdirSync(ERROS_DIR, { recursive: true });
  const tempPath = path.join(
    ERROS_DIR,
    `${gerarSlug(vaga.empresa)}-${vaga.linkedin_id}-temp.png`
  );

  try {
    await page.screenshot({ path: tempPath, fullPage: true });
  } catch (errShot) {
    console.error(
      "Não foi possível capturar screenshot da página:",
      errShot instanceof Error ? errShot.message : errShot
    );
    return;
  }

  try {
    const resultadoDrive = await enviarScreenshotErroParaDrive(
      vaga.empresa,
      tempPath
    );
    salvarDriveUrlVaga(vaga.id, resultadoDrive.pastaUrl);

    const caminhoFinalLocal = path.join(
      ERROS_DIR,
      `${gerarSlug(vaga.empresa)}-${vaga.linkedin_id}-${resultadoDrive.nomeArquivo}`
    );
    fs.renameSync(tempPath, caminhoFinalLocal);

    console.error(
      `Screenshot de erro salvo localmente em:\n  ${caminhoFinalLocal}`
    );
    console.error(
      `Screenshot de erro enviado ao Google Drive:\n  ${resultadoDrive.caminhoLogico}\n  Link da pasta: ${resultadoDrive.pastaUrl}`
    );
  } catch (errDrive) {
    const fallbackLocal = path.join(
      ERROS_DIR,
      `${gerarSlug(vaga.empresa)}-${vaga.linkedin_id}-erro_local_${Date.now()}.png`
    );
    if (fs.existsSync(tempPath)) {
      fs.renameSync(tempPath, fallbackLocal);
    }
    console.error(
      `Screenshot salvo localmente em ${fallbackLocal}, mas falhou envio ao Google Drive:`,
      errDrive instanceof Error ? errDrive.message : errDrive
    );
  }
}

export async function aplicarNaVaga(
  identificador: string,
  modo: "auto" | "id" | "linkedin_id" = "auto"
): Promise<void> {
  const vaga = buscarVagaPorIdentificador(identificador, modo);
  if (!vaga) {
    throw new Error(
      `Vaga "${identificador}" não encontrada no banco (use ID #id ou linkedin_id).`
    );
  }

  const pastaPacote = obterPastaSaidaVaga(vaga);
  const caminhoPdf = path.join(pastaPacote, "curriculo.pdf");
  const caminhoCurriculoMd = path.join(pastaPacote, "curriculo.md");
  const caminhoCarta = path.join(pastaPacote, "carta-de-apresentacao.md");

  console.log(
    `Iniciando aplicação assistida para [ID #${vaga.id} | ${vaga.linkedin_id}]: "${vaga.titulo}" @ ${vaga.empresa}`
  );

  // Baixa sempre a versão atual do curriculo.pdf diretamente do Google Drive da vaga
  console.log(
    `Baixando "curriculo.pdf" atualizado do Google Drive (${vaga.empresa})...`
  );
  const downloadDrive = await baixarCurriculoDaVagaDoDrive(
    vaga.empresa,
    caminhoPdf
  );
  salvarDriveUrlVaga(vaga.id, downloadDrive.pastaUrl);
  console.log(
    `Currículo obtido do Google Drive (${downloadDrive.nomeArquivoDrive}) -> ${caminhoPdf}`
  );

  const curriculoGeradoMd = fs.existsSync(caminhoCurriculoMd)
    ? fs.readFileSync(caminhoCurriculoMd, "utf-8").trim()
    : "";
  const cartaTexto = fs.existsSync(caminhoCarta)
    ? fs.readFileSync(caminhoCarta, "utf-8").trim()
    : "";

  const context = await chromium.launchPersistentContext(BROWSER_DATA_DIR, {
    headless: false,
    locale: "pt-BR",
    timezoneId: "America/Sao_Paulo",
    args: ["--disable-dev-shm-usage", "--lang=pt-BR"],
    slowMo: 120,
    viewport: { width: 1366, height: 850 },
  });

  // Blindagem contra helper __name injetado pelo esbuild/tsx em callbacks .evaluate()
  await context.addInitScript("globalThis.__name = (fn) => fn;");

  const rl = readline.createInterface({ input, output });
  let page: Page | null = null;

  try {
    page = context.pages()[0] ?? (await context.newPage());
    await page.goto(vaga.url, { waitUntil: "domcontentloaded" });
    await page.waitForTimeout(2000);

    const urlAtual = page.url();
    if (
      urlAtual.includes("/login") ||
      urlAtual.includes("/authwall") ||
      urlAtual.includes("/checkpoint")
    ) {
      throw new Error(
        `Sessão do LinkedIn expirada ou bloqueada (${urlAtual}). Rode 'npm run login' para renovar.`
      );
    }

    await page
      .locator("main h1, h1")
      .first()
      .waitFor({ state: "visible", timeout: 10000 })
      .catch(() => {});

    if (await detectarVagaEncerrada(page)) {
      registrarResultadoAplicacao(vaga.id, "ENCERRADA");
      console.log(
        `\n[Status -> ENCERRADA] A vaga #${vaga.id} ("${vaga.titulo}" @ ${vaga.empresa}) não aceita mais candidaturas no LinkedIn.`
      );
      return;
    }

    const botaoEasyApply = await localizarBotaoEasyApply(page);

    if (!botaoEasyApply) {
      console.log("\n========================================================");
      console.log(
        "Esta vaga não possui botão 'Candidatura simplificada' (Easy Apply)."
      );
      console.log(`Arquivos prontos em: ${pastaPacote}`);
      console.log(`Pasta no Google Drive: ${downloadDrive.pastaUrl}`);
      console.log("========================================================\n");

      const respExterna = (
        await rl.question(
          "Você pode iniciar/concluir a candidatura externa manualmente na janela aberta.\n" +
            "Pressione ENTER para marcar como EXTERNA_MANUAL no banco (ou digite 'cancelar' para sair sem alterar): "
        )
      )
        .trim()
        .toLowerCase();

      if (respExterna === "cancelar") {
        console.log("Operação cancelada pelo usuário. Status mantido inalterado.");
        return;
      }

      registrarResultadoAplicacao(vaga.id, "EXTERNA_MANUAL");
      console.log(
        `Status da vaga #${vaga.id} atualizado para 'EXTERNA_MANUAL'.`
      );
      return;
    }

    await botaoEasyApply.click({ timeout: 8000 });
    await page.waitForTimeout(1200);

    let curriculoAnexado = false;

    for (let etapa = 1; etapa <= MAX_ETAPAS_MODAL; etapa++) {
      const container = await obterContainerFormulario(page);
      const assinaturaAntes = await obterAssinaturaEtapa(container);
      console.log(`\n--- Etapa ${etapa} do formulário Easy Apply ---`);

      curriculoAnexado = await anexarCurriculoObrigatorioDoDrive(
        page,
        container,
        caminhoPdf,
        curriculoAnexado
      );

      await manterApenasQuatroExperienciasMaisRecentes(page, container);
      await corrigirCardsComCidadeCirilica(page, container);

      const camposPendentes = await extrairCamposPendentesDaEtapa(
        page,
        container,
        cartaTexto,
        curriculoGeradoMd
      );
      const precisaRevisaoEtapa = await aplicarRespostasNosCampos(
        page,
        camposPendentes,
        vaga,
        curriculoGeradoMd
      );

      const salvouSubform = await clicarBotaoSalvarSubformularioSeExistir(
        page,
        container
      );
      if (salvouSubform) {
        await manterApenasQuatroExperienciasMaisRecentes(page, container);
        await corrigirCardsComCidadeCirilica(page, container);
      }

      const padraoBotaoEnviarFinal =
        /^(enviar candidatura|enviar aplicação|enviar|submit application|submit)$/i;

      const botaoEnviarFinal =
        (await localizarBotaoPorPadrao(container, padraoBotaoEnviarFinal)) ??
        (await localizarBotaoPorPadrao(
          container,
          /enviar candidatura|submit application/i
        ));

      if (botaoEnviarFinal) {
        console.log("\n========================================================");
        console.log("REVISÃO HUMANA FINAL — PRONTA PARA ENVIO!");
        console.log(`Vaga: ${vaga.titulo} — ${vaga.empresa}`);
        console.log(
          "1. Confira os dados e o currículo anexado na janela do navegador."
        );
        console.log("2. Escolha uma opção abaixo:");
        console.log(
          "   - Digite 'enviar' para o script clicar em 'Enviar candidatura' agora"
        );
        console.log(
          "   - Pressione ENTER se você mesmo já clicou em 'Enviar candidatura' na janela"
        );
        console.log(
          "   - Digite 'cancelar' para fechar sem enviar e manter status atual"
        );
        console.log("========================================================\n");

        const decisao = (
          await rl.question("Sua escolha [enviar / ENTER / cancelar]: ")
        )
          .trim()
          .toLowerCase();

        if (decisao === "cancelar") {
          console.log(
            "Envio cancelado pelo usuário. Status mantido sem envio."
          );
          return;
        }

        if (decisao === "enviar") {
          const btnConfirm =
            (await localizarBotaoPorPadrao(
              container,
              padraoBotaoEnviarFinal
            )) ??
            (await localizarBotaoPorPadrao(
              container,
              /enviar candidatura|submit application/i
            ));
          if (!btnConfirm) {
            throw new Error(
              "Botão 'Enviar candidatura' não encontrado no momento do disparo."
            );
          }
          await btnConfirm.click({ timeout: 6000 });
          await page.waitForTimeout(2500);
        }

        registrarResultadoAplicacao(vaga.id, "ENVIADA");
        console.log(
          `\nCandidatura concluída! Vaga #${vaga.id} marcada como 'ENVIADA'.`
        );
        return;
      }

      if (precisaRevisaoEtapa) {
        const respRev = (
          await rl.question(
            "\nAlguns campos desta etapa precisam da sua revisão na janela do navegador.\n" +
              "Preencha/ajuste na tela (sem enviar ainda) e pressione ENTER aqui para continuar (ou digite 'erro' para abortar com screenshot): "
          )
        )
          .trim()
          .toLowerCase();

        if (respRev === "erro") {
          throw new Error(
            "Aplicação abortada manualmente devido a campos pendentes."
          );
        }
      }

      // Se rolamos o modal antes, rola também para garantir visibilidade do botão Avançar/Avaliar no rodapé
      await rolarModalAteOFim(container, page);

      const botaoAvancar =
        (await localizarBotaoPorPadrao(
          container,
          /^(avaliar|avaliar candidatura|revisar|revisar candidatura|review|review application|avançar|próximo|continuar|next|continue)$/i
        )) ??
        (await localizarBotaoPorPadrao(
          container,
          /avaliar sua candidatura|revisar sua candidatura|review your application/i
        ));

      if (!botaoAvancar) {
        const respManual = (
          await rl.question(
            "\nNão encontrei botão 'Avançar'/'Revisar' automaticamente nesta tela.\n" +
              "Se você já concluiu o envio manualmente digite 'enviada'; se avançou para a próxima tela pressione ENTER; ou digite 'erro' para salvar screenshot: "
          )
        )
          .trim()
          .toLowerCase();

        if (respManual === "enviada") {
          registrarResultadoAplicacao(vaga.id, "ENVIADA");
          console.log(`Vaga #${vaga.id} marcada como 'ENVIADA'.`);
          return;
        }
        if (respManual === "erro") {
          throw new Error(
            "Fluxo interrompido: botão de avanço não encontrado no modal."
          );
        }
        continue;
      }

      await botaoAvancar.click({ timeout: 5000 });
      await page.waitForTimeout(1200);

      const containerApos = await obterContainerFormulario(page).catch(
        () => container
      );
      const assinaturaDepois = await obterAssinaturaEtapa(containerApos);
      const travouNaMesmaEtapa =
        Boolean(assinaturaAntes) && assinaturaAntes === assinaturaDepois;

      if (
        (await temErroValidacaoVisivel(containerApos)) ||
        travouNaMesmaEtapa
      ) {
        const abriuNovosInputs =
          !travouNaMesmaEtapa &&
          assinaturaDepois.split("#")[1] !== assinaturaAntes.split("#")[1];

        if (abriuNovosInputs) {
          continue;
        }

        const respVal = (
          await rl.question(
            "\nO formulário permaneceu na mesma etapa ou sinalizou validação pendente.\n" +
              "Corrija/avance manualmente na janela aberta e pressione ENTER aqui para retomar (ou digite 'erro' para registrar falha com screenshot): "
          )
        )
          .trim()
          .toLowerCase();

        if (respVal === "erro") {
          throw new Error(
            "Erro de validação nos campos obrigatórios do Easy Apply."
          );
        }
      }
    }

    throw new Error(
      `Limite de ${MAX_ETAPAS_MODAL} etapas atingido sem alcançar a tela final de revisão.`
    );
  } catch (err) {
    const mensagem = err instanceof Error ? err.message : String(err);
    await capturarESalvarScreenshotErro(page, vaga, mensagem);
    process.exitCode = 1;
  } finally {
    rl.close();
    await context.close();
  }
}

if (require.main === module) {
  const { identificador, modo } = extrairArgumentosCli(process.argv);

  if (!identificador) {
    exibirAjudaComVagas();
    process.exit(1);
  }

  aplicarNaVaga(identificador, modo).catch((err: unknown) => {
    console.error(
      "Erro fatal na aplicação assistida:",
      err instanceof Error ? err.message : err
    );
    process.exit(1);
  });
}
