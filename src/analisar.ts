import "dotenv/config";
import { Type, Schema } from "@google/genai";
import {
  listarVagasPendentesAnalise,
  salvarAnaliseVaga,
  VagaRow,
} from "./db.js";
import { carregarBasePerfil } from "./perfil.js";
import {
  aguardar,
  ehErroTransitorioGemini,
  formatarResumoModelos,
  gerarJsonEstruturado,
  MODELO_GEMINI_ANALISE,
  obterClienteGemini,
} from "./gemini.js";

const TAMANHO_LOTE_PADRAO = Math.min(
  8,
  Math.max(1, Number(process.env.ANALISE_TAMANHO_LOTE) || 4)
);
const MAX_CHARS_DESCRICOES_LOTE = 24_000;
const PAUSA_ENTRE_LOTES_MS = 2000;
const PAUSA_APOS_INSTABILIDADE_MS = 8000;
const PAUSA_REPROCESSAMENTO_MS = Math.max(
  5000,
  Number(process.env.ANALISE_PAUSA_REPROCESSAMENTO_MS) || 45_000
);
const ARQUIVOS_PERFIL_EXCLUIDOS_TRIAGEM = [
  "Template_Curriculo.md",
  "Exemplos_Respostas.md",
];

interface AnaliseEstruturada {
  nota: number;
  pontos_fortes: string[];
  pontos_fracos: string[];
  veredito: string;
}

interface AnaliseLoteItem extends AnaliseEstruturada {
  vaga_id: number;
}

interface AnaliseLoteResposta {
  avaliacoes: AnaliseLoteItem[];
}

interface ResultadoVagaAnalisada {
  nota: number;
  analiseTexto: string;
}

const analiseSchema: Schema = {
  type: Type.OBJECT,
  properties: {
    nota: {
      type: Type.NUMBER,
      description:
        "Nota de 0 a 10 indicando a aderência do candidato aos requisitos da vaga.",
    },
    pontos_fortes: {
      type: Type.ARRAY,
      items: { type: Type.STRING },
      description:
        "Lista objetiva de pontos fortes e experiências do perfil alinhados à vaga.",
    },
    pontos_fracos: {
      type: Type.ARRAY,
      items: { type: Type.STRING },
      description:
        "Lista objetiva de lacunas, requisitos ausentes ou riscos em relação à vaga.",
    },
    veredito: {
      type: Type.STRING,
      description:
        "Recomendação direta sobre valer a pena se candidatar e estratégia sugerida.",
    },
  },
  required: ["nota", "pontos_fortes", "pontos_fracos", "veredito"],
};

const analiseLoteSchema: Schema = {
  type: Type.OBJECT,
  properties: {
    avaliacoes: {
      type: Type.ARRAY,
      description:
        "Lista com exatamente uma avaliação independente para cada VAGA_ID fornecida.",
      items: {
        type: Type.OBJECT,
        properties: {
          vaga_id: {
            type: Type.INTEGER,
            description: "O identificador numérico exato (VAGA_ID) da vaga.",
          },
          nota: {
            type: Type.NUMBER,
            description:
              "Nota de 0 a 10 indicando a aderência do candidato aos requisitos desta vaga.",
          },
          pontos_fortes: {
            type: Type.ARRAY,
            items: { type: Type.STRING },
            description:
              "Lista objetiva de pontos fortes e experiências do perfil alinhados a esta vaga.",
          },
          pontos_fracos: {
            type: Type.ARRAY,
            items: { type: Type.STRING },
            description:
              "Lista objetiva de lacunas, requisitos ausentes ou riscos em relação a esta vaga.",
          },
          veredito: {
            type: Type.STRING,
            description:
              "Recomendação direta sobre valer a pena se candidatar e estratégia sugerida.",
          },
        },
        required: [
          "vaga_id",
          "nota",
          "pontos_fortes",
          "pontos_fracos",
          "veredito",
        ],
      },
    },
  },
  required: ["avaliacoes"],
};

export function dividirEmLotes(
  vagas: VagaRow[],
  maxPorLote: number,
  maxCharsDescricoes = MAX_CHARS_DESCRICOES_LOTE
): VagaRow[][] {
  const limiteItens = Math.max(1, Math.floor(maxPorLote));
  const lotes: VagaRow[][] = [];
  let loteAtual: VagaRow[] = [];
  let charsAtual = 0;

  for (const vaga of vagas) {
    const tamanhoVaga = (vaga.descricao ?? "").length + vaga.titulo.length;
    const excedeuQuantidade = loteAtual.length >= limiteItens;
    const excedeuChars =
      loteAtual.length > 0 && charsAtual + tamanhoVaga > maxCharsDescricoes;

    if (excedeuQuantidade || excedeuChars) {
      lotes.push(loteAtual);
      loteAtual = [];
      charsAtual = 0;
    }

    loteAtual.push(vaga);
    charsAtual += tamanhoVaga;
  }

  if (loteAtual.length > 0) {
    lotes.push(loteAtual);
  }

  return lotes;
}

function formatarAnaliseTexto(analise: AnaliseEstruturada): string {
  const fortesList = Array.isArray(analise.pontos_fortes)
    ? analise.pontos_fortes.filter((p) => typeof p === "string" && p.trim())
    : [];
  const fracosList = Array.isArray(analise.pontos_fracos)
    ? analise.pontos_fracos.filter((p) => typeof p === "string" && p.trim())
    : [];

  const fortes =
    fortesList.length > 0
      ? fortesList.map((p) => `- ${p}`).join("\n")
      : "- Nenhum ponto forte destacado.";

  const fracos =
    fracosList.length > 0
      ? fracosList.map((p) => `- ${p}`).join("\n")
      : "- Nenhuma lacuna relevante identificada.";

  return [
    "Pontos Fortes:",
    fortes,
    "",
    "Pontos Fracos:",
    fracos,
    "",
    "Veredito:",
    String(analise.veredito ?? "").trim(),
  ].join("\n");
}

function normalizarAnalise(raw: AnaliseEstruturada): ResultadoVagaAnalisada {
  const notaBruta = Number(raw.nota);
  if (!Number.isFinite(notaBruta)) {
    throw new Error(`Nota inválida retornada pelo modelo: ${String(raw.nota)}`);
  }

  const notaNormalizada = Math.max(
    0,
    Math.min(10, Math.round(notaBruta * 10) / 10)
  );

  return {
    nota: notaNormalizada,
    analiseTexto: formatarAnaliseTexto(raw),
  };
}

function formatarBlocoVaga(vaga: VagaRow): string {
  return [
    `VAGA_ID: ${vaga.id}`,
    `Título: ${vaga.titulo}`,
    `Empresa: ${vaga.empresa}`,
    `Modalidade de candidatura: ${
      vaga.easy_apply ? "Easy Apply (Simplificada)" : "Site Externo"
    }`,
    `URL: ${vaga.url}`,
    "Descrição da Vaga:",
    vaga.descricao,
  ].join("\n");
}

async function avaliarVagaComGemini(
  perfilEnxuto: string,
  vaga: VagaRow
): Promise<{
  resultado: ResultadoVagaAnalisada;
  modeloUsado: string;
  teveErroTransitorio: boolean;
}> {
  const prompt = `Você é um especialista sênior em recrutamento técnico e triagem de carreira.
Compare o PERFIL DO CANDIDATO com a VAGA abaixo de forma realista, criteriosa e honesta.

=== PERFIL DO CANDIDATO ===
${perfilEnxuto}

=== DADOS DA VAGA ===
${formatarBlocoVaga(vaga)}
`;

  const {
    dados: parsed,
    modeloUsado,
    teveErroTransitorio,
  } = await gerarJsonEstruturado<AnaliseEstruturada>({
    prompt,
    schema: analiseSchema,
    temperature: 0.2,
    modelo: MODELO_GEMINI_ANALISE,
  });

  return {
    resultado: normalizarAnalise(parsed),
    modeloUsado,
    teveErroTransitorio,
  };
}

async function avaliarLoteComGemini(
  perfilEnxuto: string,
  lote: VagaRow[]
): Promise<{
  resultados: Map<number, ResultadoVagaAnalisada>;
  faltantes: VagaRow[];
  modeloUsado: string;
  teveErroTransitorio: boolean;
}> {
  if (lote.length === 1) {
    const vaga = lote[0];
    const { resultado, modeloUsado, teveErroTransitorio } =
      await avaliarVagaComGemini(perfilEnxuto, vaga);
    return {
      resultados: new Map([[vaga.id, resultado]]),
      faltantes: [],
      modeloUsado,
      teveErroTransitorio,
    };
  }

  const idsEsperados = new Set(lote.map((v) => v.id));
  const blocosVagas = lote
    .map((vaga, idx) => `--- VAGA ${idx + 1}/${lote.length} ---\n${formatarBlocoVaga(vaga)}`)
    .join("\n\n");

  const prompt = `Você é um especialista sênior em recrutamento técnico e triagem de carreira.
Compare o PERFIL DO CANDIDATO com CADA UMA das ${lote.length} vagas abaixo de forma independente, realista, criteriosa e honesta.

INSTRUÇÕES IMPORTANTES:
- Retorne EXATAMENTE ${lote.length} itens em "avaliacoes", um para cada VAGA_ID listada (${Array.from(idsEsperados).join(", ")}).
- Não misture requisitos ou experiências entre vagas diferentes; avalie cada vaga isoladamente contra o perfil.
- Mantenha o campo "vaga_id" exatamente igual ao número de VAGA_ID informado.

=== PERFIL DO CANDIDATO ===
${perfilEnxuto}

=== VAGAS PARA AVALIAR ===
${blocosVagas}
`;

  const { dados, modeloUsado, teveErroTransitorio } =
    await gerarJsonEstruturado<AnaliseLoteResposta>({
      prompt,
      schema: analiseLoteSchema,
      temperature: 0.2,
      modelo: MODELO_GEMINI_ANALISE,
    });

  const resultados = new Map<number, ResultadoVagaAnalisada>();

  for (const item of dados.avaliacoes ?? []) {
    const id = Number(item.vaga_id);
    if (!Number.isInteger(id) || !idsEsperados.has(id) || resultados.has(id)) {
      continue;
    }

    try {
      resultados.set(id, normalizarAnalise(item));
    } catch (err) {
      console.warn(
        `  ! Avaliação ignorada para vaga #${id} no lote:`,
        err instanceof Error ? err.message : err
      );
    }
  }

  const faltantes = lote.filter((v) => !resultados.has(v.id));

  return {
    resultados,
    faltantes,
    modeloUsado,
    teveErroTransitorio,
  };
}

function registrarResultadosLote(
  lote: VagaRow[],
  resultados: Map<number, ResultadoVagaAnalisada>,
  modeloUsado: string,
  indicesPorId: Map<number, number>,
  totalVagas: number
): number {
  let salvas = 0;
  const tagModelo =
    modeloUsado !== MODELO_GEMINI_ANALISE ? ` [via ${modeloUsado}]` : "";

  for (const vaga of lote) {
    const res = resultados.get(vaga.id);
    if (!res) continue;

    salvarAnaliseVaga(vaga.id, res.nota, res.analiseTexto);
    salvas++;

    const posicao = indicesPorId.get(vaga.id) ?? 0;
    console.log(
      `[${posicao}/${totalVagas}] Nota ${res.nota.toFixed(1)}${tagModelo} | #${vaga.id} "${vaga.titulo}" @ ${vaga.empresa}`
    );
  }

  return salvas;
}

async function processarLotes(
  perfilEnxuto: string,
  vagas: VagaRow[],
  tamanhoLote: number,
  indicesPorId: Map<number, number>,
  totalGeral: number,
  fallbackIndividualSeErroNaoTransitorio: boolean
): Promise<{ analisadas: number; pendentesRetry: VagaRow[] }> {
  const lotes = dividirEmLotes(vagas, tamanhoLote);
  let analisadas = 0;
  const pendentesRetry: VagaRow[] = [];

  for (let i = 0; i < lotes.length; i++) {
    const lote = lotes[i];
    const idsTexto = lote.map((v) => `#${v.id}`).join(", ");
    if (lote.length > 1) {
      console.log(
        `[Lote ${i + 1}/${lotes.length}] Analisando ${lote.length} vagas (${idsTexto})...`
      );
    }

    let houveInstabilidade = false;

    try {
      const { resultados, faltantes, modeloUsado, teveErroTransitorio } =
        await avaliarLoteComGemini(perfilEnxuto, lote);

      houveInstabilidade = teveErroTransitorio;
      analisadas += registrarResultadosLote(
        lote,
        resultados,
        modeloUsado,
        indicesPorId,
        totalGeral
      );

      if (faltantes.length > 0) {
        console.warn(
          `  ! Lote ${i + 1}/${lotes.length} omitiu ${faltantes.length} vaga(s) (${faltantes
            .map((v) => `#${v.id}`)
            .join(", ")}). Marcadas para nova tentativa.`
        );
        pendentesRetry.push(...faltantes);
        houveInstabilidade = true;
      }
    } catch (err) {
      const transitorio = ehErroTransitorioGemini(err);
      houveInstabilidade = transitorio;

      if (
        fallbackIndividualSeErroNaoTransitorio &&
        lote.length > 1 &&
        !transitorio
      ) {
        console.warn(
          `  ! Falha estrutural no lote ${i + 1}/${lotes.length}. Tentando vagas individualmente...`
        );
        for (const vaga of lote) {
          try {
            const { resultado, modeloUsado, teveErroTransitorio } =
              await avaliarVagaComGemini(perfilEnxuto, vaga);
            if (teveErroTransitorio) houveInstabilidade = true;
            analisadas += registrarResultadosLote(
              [vaga],
              new Map([[vaga.id, resultado]]),
              modeloUsado,
              indicesPorId,
              totalGeral
            );
          } catch (errInd) {
            console.error(
              `[${indicesPorId.get(vaga.id)}/${totalGeral}] Erro ao analisar vaga #${vaga.id} (${vaga.titulo}):`,
              errInd instanceof Error ? errInd.message : errInd
            );
            pendentesRetry.push(vaga);
          }
        }
      } else {
        console.error(
          `[Lote ${i + 1}/${lotes.length}] Erro ao analisar vaga(s) ${idsTexto}:`,
          err instanceof Error ? err.message : err
        );
        pendentesRetry.push(...lote);
      }
    }

    if (i < lotes.length - 1) {
      const pausaMs = houveInstabilidade
        ? PAUSA_APOS_INSTABILIDADE_MS
        : PAUSA_ENTRE_LOTES_MS;
      await aguardar(pausaMs);
    }
  }

  return { analisadas, pendentesRetry };
}

export async function analisarVagasPendentes(): Promise<void> {
  obterClienteGemini();

  console.log(
    `Modelo Gemini selecionado: ${formatarResumoModelos(MODELO_GEMINI_ANALISE)}`
  );

  const perfilEnxuto = carregarBasePerfil("./perfil", {
    excluirArquivos: ARQUIVOS_PERFIL_EXCLUIDOS_TRIAGEM,
  });
  const pendentes = listarVagasPendentesAnalise();

  if (pendentes.length === 0) {
    console.log("Nenhuma vaga pendente de análise (nota IS NULL).");
    return;
  }

  const indicesPorId = new Map<number, number>();
  pendentes.forEach((vaga, idx) => indicesPorId.set(vaga.id, idx + 1));

  const lotesIniciais = dividirEmLotes(pendentes, TAMANHO_LOTE_PADRAO);
  console.log(
    `Iniciando análise de ${pendentes.length} vaga(s) em ${lotesIniciais.length} lote(s) (até ${TAMANHO_LOTE_PADRAO} vagas/chamada)...`
  );

  const rodada1 = await processarLotes(
    perfilEnxuto,
    pendentes,
    TAMANHO_LOTE_PADRAO,
    indicesPorId,
    pendentes.length,
    false
  );

  let analisadasComSucesso = rodada1.analisadas;
  let falhasFinais = rodada1.pendentesRetry;

  if (falhasFinais.length > 0) {
    console.warn(
      `\n${falhasFinais.length} vaga(s) falharam na 1ª rodada (${falhasFinais
        .map((v) => `#${v.id}`)
        .join(", ")}). Aguardando ${Math.round(
        PAUSA_REPROCESSAMENTO_MS / 1000
      )}s para 2ª rodada de recuperação...`
    );
    await aguardar(PAUSA_REPROCESSAMENTO_MS);

    const tamanhoLoteRetry =
      falhasFinais.length <= 2
        ? 1
        : Math.max(1, Math.floor(TAMANHO_LOTE_PADRAO / 2));

    const rodada2 = await processarLotes(
      perfilEnxuto,
      falhasFinais,
      tamanhoLoteRetry,
      indicesPorId,
      pendentes.length,
      true
    );

    analisadasComSucesso += rodada2.analisadas;
    falhasFinais = rodada2.pendentesRetry;
  }

  console.log(
    `\nAnálise finalizada! ${analisadasComSucesso}/${pendentes.length} vaga(s) atualizadas com status = 'ANALISADA'.`
  );

  if (falhasFinais.length > 0) {
    console.warn(
      `Atenção: ${falhasFinais.length} vaga(s) permaneceram pendentes (nota IS NULL) no banco: ${falhasFinais
        .map((v) => `#${v.id}`)
        .join(", ")}. Execute "npm run analisar" novamente para reprocessá-las.`
    );
  }
}

if (require.main === module) {
  analisarVagasPendentes().catch((err) => {
    console.error("Erro na execução da análise:", err);
    process.exit(1);
  });
}
