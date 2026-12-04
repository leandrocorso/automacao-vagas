import "dotenv/config";
import * as fs from "node:fs";
import * as path from "node:path";
import { Type, Schema } from "@google/genai";
import { marked } from "marked";
import { chromium } from "playwright";
import {
  atualizarStatusVaga,
  buscarVagaPorIdentificador,
  listarVagasAnalisadas,
  salvarDriveUrlVaga,
  VagaRow,
} from "./db.js";
import { carregarBasePerfil } from "./perfil.js";
import {
  gerarJsonEstruturado,
  MODELO_FALLBACK,
  MODELO_GEMINI,
  obterClienteGemini,
} from "./gemini.js";
import { enviarPacoteVagaParaDrive } from "./drive.js";

export interface PacoteCandidatura {
  curriculo_md: string;
  carta_apresentacao_md: string;
  resposta_recrutador_md: string;
  resumo_adaptacoes: string[];
  lacunas_identificadas: string[];
}

const pacoteSchema: Schema = {
  type: Type.OBJECT,
  properties: {
    curriculo_md: {
      type: Type.STRING,
      description:
        "Currículo adaptado completo em Markdown seguindo rigorosamente Template_Curriculo.md.",
    },
    carta_apresentacao_md: {
      type: Type.STRING,
      description:
        "Carta de apresentação em Markdown (3 a 4 parágrafos diretos, no idioma da vaga).",
    },
    resposta_recrutador_md: {
      type: Type.STRING,
      description:
        "Mensagem curta e cordial para recrutador no LinkedIn.",
    },
    resumo_adaptacoes: {
      type: Type.ARRAY,
      items: { type: Type.STRING },
      description:
        "Lista objetiva das adaptações realizadas no currículo para esta vaga.",
    },
    lacunas_identificadas: {
      type: Type.ARRAY,
      items: { type: Type.STRING },
      description:
        "Requisitos da vaga ausentes no perfil do candidato que exigem atenção na entrevista.",
    },
  },
  required: [
    "curriculo_md",
    "carta_apresentacao_md",
    "resposta_recrutador_md",
    "resumo_adaptacoes",
    "lacunas_identificadas",
  ],
};

export function gerarSlug(texto: string): string {
  return texto
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "");
}

export function obterPastaSaidaVaga(
  vaga: Pick<VagaRow, "empresa" | "linkedin_id">
): string {
  return path.resolve(
    process.cwd(),
    "vagas",
    `${gerarSlug(vaga.empresa)}-${vaga.linkedin_id}`
  );
}

async function gerarPdfAts(markdown: string, caminhoPdf: string): Promise<void> {
  const htmlCorpo = await marked.parse(markdown);
  const htmlCompleto = `
    <!DOCTYPE html>
    <html lang="pt-BR">
      <head>
        <meta charset="UTF-8" />
        <style>
          body {
            font-family: Arial, Helvetica, sans-serif;
            font-size: 10.5pt;
            line-height: 1.42;
            color: #111;
            margin: 0;
          }
          h1 {
            font-size: 16pt;
            margin: 0 0 4px 0;
          }
          h2 {
            font-size: 11.5pt;
            border-bottom: 1px solid #333;
            padding-bottom: 2px;
            margin: 14px 0 6px 0;
            text-transform: uppercase;
            letter-spacing: 0.3px;
          }
          h3 {
            font-size: 10.5pt;
            margin: 10px 0 2px 0;
          }
          hr {
            display: none;
          }
          p, li {
            margin: 3px 0;
          }
          ul {
            padding-left: 18px;
            margin: 4px 0;
          }
          a {
            color: #111;
            text-decoration: none;
          }
        </style>
      </head>
      <body>${htmlCorpo}</body>
    </html>
  `;

  const browser = await chromium.launch({
    headless: true,
    args: ["--disable-dev-shm-usage"],
  });

  try {
    const page = await browser.newPage();
    await page.setContent(htmlCompleto, { waitUntil: "load" });
    await page.pdf({
      path: caminhoPdf,
      format: "A4",
      margin: { top: "14mm", right: "14mm", bottom: "14mm", left: "14mm" },
      printBackground: false,
    });
  } finally {
    await browser.close();
  }
}

function extrairArgumentosCli(argv: string[]): {
  identificador: string | null;
  modo: "auto" | "id" | "linkedin_id";
  apenasDrive: boolean;
} {
  const args = argv.slice(2);
  const apenasDrive = args.includes("--apenas-drive");

  for (const arg of args) {
    if (arg.startsWith("--id=")) {
      return {
        identificador: arg.slice("--id=".length).trim(),
        modo: "id",
        apenasDrive,
      };
    }
    if (arg.startsWith("--vaga=")) {
      return {
        identificador: arg.slice("--vaga=".length).trim(),
        modo: "linkedin_id",
        apenasDrive,
      };
    }
  }

  const posicional = args.find((arg) => !arg.startsWith("-"));
  if (posicional) {
    return { identificador: posicional.trim(), modo: "auto", apenasDrive };
  }

  return { identificador: null, modo: "auto", apenasDrive };
}

function exibirAjudaComVagasDisponiveis(): void {
  console.error(
    "Uso:\n" +
      "  npm run gerar -- <ID_OU_LINKEDIN_ID>\n" +
      "  npm run gerar -- <ID_OU_LINKEDIN_ID> --apenas-drive   (envia pacote local já gerado ao Drive)\n" +
      "  npx tsx src/gerarMateriais.ts --id=<ID_BANCO>\n" +
      "  npx tsx src/gerarMateriais.ts --vaga=<LINKEDIN_ID>\n"
  );

  const analisadas = listarVagasAnalisadas().slice(0, 10);
  if (analisadas.length > 0) {
    console.error("Vagas analisadas disponíveis no banco:");
    for (const v of analisadas) {
      const nota = (v.nota ?? 0).toFixed(1);
      const tipo = v.easy_apply ? "Easy Apply" : "Externa";
      console.error(
        `  - ID #${v.id} | linkedin_id=${v.linkedin_id} | Nota ${nota} | [${v.status}] ${v.titulo} @ ${v.empresa} (${tipo})`
      );
    }
  }
}

async function sincronizarPastaComDrive(
  vaga: VagaRow,
  pastaSaida: string
): Promise<void> {
  console.log(`\nEnviando arquivos para o Google Drive (${vaga.empresa})...`);
  const resultado = await enviarPacoteVagaParaDrive(vaga.empresa, pastaSaida);
  salvarDriveUrlVaga(vaga.id, resultado.pastaUrl);

  console.log(`Salvo no Google Drive com sucesso!`);
  console.log(`  Caminho: ${resultado.caminhoLogico}`);
  console.log(`  Link:    ${resultado.pastaUrl}`);
  console.log(`  Arquivos (${resultado.arquivosEnviados.length}): ${resultado.arquivosEnviados.join(", ")}`);
}

export async function gerarMaterialParaVaga(
  identificador: string,
  modo: "auto" | "id" | "linkedin_id" = "auto",
  apenasDrive = false
): Promise<string> {
  const vaga = buscarVagaPorIdentificador(identificador, modo);
  if (!vaga) {
    throw new Error(
      `Vaga "${identificador}" não encontrada no banco (tente o ID numérico #id ou o linkedin_id).`
    );
  }

  const pastaSaida = obterPastaSaidaVaga(vaga);

  if (apenasDrive) {
    if (!fs.existsSync(pastaSaida)) {
      throw new Error(
        `Pasta local ainda não existe para esta vaga: ${pastaSaida}\nRode primeiro sem --apenas-drive.`
      );
    }
    await sincronizarPastaComDrive(vaga, pastaSaida);
    return pastaSaida;
  }

  obterClienteGemini();

  const promptPath = path.resolve(process.cwd(), "prompts/career-assistant.md");
  if (!fs.existsSync(promptPath)) {
    throw new Error(`System prompt não encontrado em: ${promptPath}`);
  }

  const systemPrompt = fs.readFileSync(promptPath, "utf-8");
  const basePerfil = carregarBasePerfil("./perfil");

  console.log(
    `Modelo Gemini selecionado: ${MODELO_GEMINI}${
      MODELO_FALLBACK ? ` (fallback: ${MODELO_FALLBACK})` : ""
    }`
  );
  console.log(
    `Gerando pacote para [ID #${vaga.id} | ${vaga.linkedin_id}]: "${vaga.titulo}" — ${vaga.empresa}...`
  );

  const prompt = `BASE DE CONHECIMENTO DO CANDIDATO:
${basePerfil}

VAGA ALVO:
Título: ${vaga.titulo}
Empresa: ${vaga.empresa}
URL: ${vaga.url}

Descrição:
${vaga.descricao}

Gere o pacote completo de candidatura seguindo rigorosamente as instruções do sistema.`;

  const { dados: pacote, modeloUsado } =
    await gerarJsonEstruturado<PacoteCandidatura>({
      prompt,
      schema: pacoteSchema,
      systemInstruction: systemPrompt,
      temperature: 0.25,
    });

  fs.mkdirSync(pastaSaida, { recursive: true });

  fs.writeFileSync(
    path.join(pastaSaida, "vaga.md"),
    `# ${vaga.titulo} — ${vaga.empresa}\n\n- **ID interno:** #${vaga.id}\n- **LinkedIn ID:** ${vaga.linkedin_id}\n- **Modalidade:** ${
      vaga.easy_apply ? "Easy Apply" : "Aplicação Externa"
    }\n- **URL:** ${vaga.url}\n\n---\n\n${vaga.descricao}\n`
  );
  fs.writeFileSync(path.join(pastaSaida, "curriculo.md"), pacote.curriculo_md);
  fs.writeFileSync(
    path.join(pastaSaida, "carta-de-apresentacao.md"),
    pacote.carta_apresentacao_md
  );
  fs.writeFileSync(
    path.join(pastaSaida, "resposta-recrutador.md"),
    pacote.resposta_recrutador_md
  );

  const caminhoPdf = path.join(pastaSaida, "curriculo.pdf");
  await gerarPdfAts(pacote.curriculo_md, caminhoPdf);

  atualizarStatusVaga(vaga.id, "PRONTA");

  console.log(
    `\nCópia local gerada (${modeloUsado}) em:\n  ${pastaSaida}`
  );

  if (pacote.resumo_adaptacoes.length > 0) {
    console.log("\n=== RESUMO DAS ADAPTAÇÕES ===");
    for (const item of pacote.resumo_adaptacoes) {
      console.log(`- ${item}`);
    }
  }

  if (pacote.lacunas_identificadas.length > 0) {
    console.log("\n=== LACUNAS IDENTIFICADAS ===");
    for (const item of pacote.lacunas_identificadas) {
      console.log(`- ${item}`);
    }
  }

  try {
    await sincronizarPastaComDrive(vaga, pastaSaida);
  } catch (errDrive) {
    console.error(
      "\nAviso: Os arquivos locais foram salvos com sucesso, mas o upload para o Google Drive falhou:\n",
      errDrive instanceof Error ? errDrive.message : errDrive
    );
    console.error(
      `Após autenticar o Drive ('npm run drive-login'), você pode enviar este pacote sem gastar tokens rodando:\n  npm run gerar -- ${vaga.id} --apenas-drive`
    );
    process.exitCode = 1;
    return pastaSaida;
  }

  console.log(
    "\nStatus da vaga atualizado para 'PRONTA'. Revise os arquivos no Google Drive antes da etapa de aplicação!"
  );

  return pastaSaida;
}

if (require.main === module) {
  const { identificador, modo, apenasDrive } = extrairArgumentosCli(
    process.argv
  );

  if (!identificador) {
    exibirAjudaComVagasDisponiveis();
    process.exit(1);
  }

  gerarMaterialParaVaga(identificador, modo, apenasDrive).catch(
    (err: unknown) => {
      console.error(
        "Erro ao gerar/enviar material:",
        err instanceof Error ? err.message : err
      );
      process.exit(1);
    }
  );
}
