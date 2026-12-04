import "dotenv/config";
import * as fs from "node:fs";
import * as path from "node:path";
import { drive as criarClienteDrive, auth as driveAuth, drive_v3 } from "@googleapis/drive";

export const DRIVE_SCOPES = ["https://www.googleapis.com/auth/drive"];

export const CREDENTIALS_PATH = path.resolve(
  process.cwd(),
  process.env.GOOGLE_DRIVE_CREDENTIALS_PATH?.trim() || "drive-credentials.json"
);

export const TOKEN_PATH = path.resolve(
  process.cwd(),
  process.env.GOOGLE_DRIVE_TOKEN_PATH?.trim() || "drive-token.json"
);

export const DRIVE_BASE_PATH =
  process.env.GOOGLE_DRIVE_BASE_PATH?.trim() || "Curriculo e vagas/vagas";

export const DRIVE_PERFIL_PATH =
  process.env.GOOGLE_DRIVE_PERFIL_PATH?.trim() || "Currículo e vagas";

interface CredenciaisOAuth {
  clientId: string;
  clientSecret: string;
}

export function lerCredenciaisOAuth(): CredenciaisOAuth {
  const envClientId = process.env.GOOGLE_CLIENT_ID?.trim();
  const envClientSecret = process.env.GOOGLE_CLIENT_SECRET?.trim();

  if (envClientId && envClientSecret) {
    return { clientId: envClientId, clientSecret: envClientSecret };
  }

  if (fs.existsSync(CREDENTIALS_PATH)) {
    const raw = JSON.parse(fs.readFileSync(CREDENTIALS_PATH, "utf-8")) as {
      installed?: { client_id?: string; client_secret?: string };
      web?: { client_id?: string; client_secret?: string };
    };

    const bloco = raw.installed ?? raw.web;
    if (bloco?.client_id && bloco?.client_secret) {
      return {
        clientId: bloco.client_id,
        clientSecret: bloco.client_secret,
      };
    }
  }

  throw new Error(
    "Credenciais OAuth do Google Drive não encontradas.\n" +
      `Salve o JSON OAuth (tipo 'App para computador') do Google Cloud Console em:\n  ${CREDENTIALS_PATH}\n` +
      "ou defina GOOGLE_CLIENT_ID e GOOGLE_CLIENT_SECRET no arquivo .env, e depois rode: npm run drive-login"
  );
}

export function criarOAuth2Client(redirectUri = "http://127.0.0.1:53682/oauth2callback") {
  const { clientId, clientSecret } = lerCredenciaisOAuth();
  return new driveAuth.OAuth2(clientId, clientSecret, redirectUri);
}

export function salvarTokenDrive(tokens: Record<string, unknown>): void {
  let existente: Record<string, unknown> = {};
  if (fs.existsSync(TOKEN_PATH)) {
    try {
      existente = JSON.parse(fs.readFileSync(TOKEN_PATH, "utf-8")) as Record<
        string,
        unknown
      >;
    } catch {
      existente = {};
    }
  }

  const mesclado = { ...existente, ...tokens };
  fs.writeFileSync(TOKEN_PATH, JSON.stringify(mesclado, null, 2), {
    mode: 0o600,
  });
}

export function obterClienteDriveAutenticado(): drive_v3.Drive {
  if (!fs.existsSync(TOKEN_PATH)) {
    throw new Error(
      `Token do Google Drive não encontrado em ${TOKEN_PATH}.\n` +
        "Execute primeiro: npm run drive-login"
    );
  }

  const oauth2Client = criarOAuth2Client();
  const tokens = JSON.parse(fs.readFileSync(TOKEN_PATH, "utf-8"));
  oauth2Client.setCredentials(tokens);

  oauth2Client.on("tokens", (novosTokens) => {
    salvarTokenDrive(novosTokens as unknown as Record<string, unknown>);
  });

  return criarClienteDrive({ version: "v3", auth: oauth2Client });
}

function removerAcentos(texto: string): string {
  return texto.normalize("NFD").replace(/[\u0300-\u036f]/g, "");
}

export function sanitizarNomePastaDrive(nome: string): string {
  const limpo = nome
    .replace(/[\\/:*?"<>|]+/g, "-")
    .replace(/\s+/g, " ")
    .trim();
  return limpo || "Empresa";
}

async function buscarOuCriarSubpasta(
  drive: drive_v3.Drive,
  parentId: string,
  nomePasta: string
): Promise<{ id: string; webViewLink: string }> {
  const res = await drive.files.list({
    q: `'${parentId}' in parents and mimeType = 'application/vnd.google-apps.folder' and trashed = false`,
    fields: "files(id, name, webViewLink)",
    pageSize: 200,
  });

  const pastas = res.data.files ?? [];
  const alvoLower = nomePasta.toLowerCase();
  const alvoSemAcento = removerAcentos(nomePasta).toLowerCase();

  const existente =
    pastas.find((p) => (p.name ?? "").toLowerCase() === alvoLower) ??
    pastas.find(
      (p) => removerAcentos(p.name ?? "").toLowerCase() === alvoSemAcento
    );

  if (existente?.id) {
    return {
      id: existente.id,
      webViewLink:
        existente.webViewLink ??
        `https://drive.google.com/drive/folders/${existente.id}`,
    };
  }

  const criada = await drive.files.create({
    requestBody: {
      name: nomePasta,
      mimeType: "application/vnd.google-apps.folder",
      parents: [parentId],
    },
    fields: "id, name, webViewLink",
  });

  const id = criada.data.id;
  if (!id) {
    throw new Error(`Falha ao criar pasta "${nomePasta}" no Google Drive.`);
  }

  return {
    id,
    webViewLink:
      criada.data.webViewLink ?? `https://drive.google.com/drive/folders/${id}`,
  };
}

async function garantirHierarquiaPastas(
  drive: drive_v3.Drive,
  segmentos: string[]
): Promise<{ id: string; webViewLink: string }> {
  let atualId = "root";
  let atualUrl = "https://drive.google.com/drive/my-drive";

  for (const seg of segmentos) {
    const limpo = seg.trim();
    if (!limpo) continue;
    const pasta = await buscarOuCriarSubpasta(drive, atualId, limpo);
    atualId = pasta.id;
    atualUrl = pasta.webViewLink;
  }

  return { id: atualId, webViewLink: atualUrl };
}

function obterMimeType(nomeArquivo: string): string {
  const ext = path.extname(nomeArquivo).toLowerCase();
  if (ext === ".pdf") return "application/pdf";
  if (ext === ".md") return "text/markdown; charset=utf-8";
  if (ext === ".png") return "image/png";
  return "application/octet-stream";
}

function escaparQueryDrive(valor: string): string {
  return valor.replace(/\\/g, "\\\\").replace(/'/g, "\\'");
}

async function enviarOuAtualizarArquivo(
  drive: drive_v3.Drive,
  pastaId: string,
  caminhoArquivoLocal: string
): Promise<string> {
  const nomeArquivo = path.basename(caminhoArquivoLocal);
  const mimeType = obterMimeType(nomeArquivo);

  const busca = await drive.files.list({
    q: `'${pastaId}' in parents and name = '${escaparQueryDrive(
      nomeArquivo
    )}' and trashed = false`,
    fields: "files(id, name)",
    pageSize: 5,
  });

  const arquivoExistente = busca.data.files?.[0];

  if (arquivoExistente?.id) {
    await drive.files.update({
      fileId: arquivoExistente.id,
      media: {
        mimeType,
        body: fs.createReadStream(caminhoArquivoLocal),
      },
      fields: "id, name",
    });
    return nomeArquivo;
  }

  await drive.files.create({
    requestBody: {
      name: nomeArquivo,
      parents: [pastaId],
    },
    media: {
      mimeType,
      body: fs.createReadStream(caminhoArquivoLocal),
    },
    fields: "id, name",
  });

  return nomeArquivo;
}

export interface ResultadoUploadDrive {
  pastaId: string;
  pastaUrl: string;
  caminhoLogico: string;
  arquivosEnviados: string[];
}

export async function enviarPacoteVagaParaDrive(
  nomeEmpresa: string,
  pastaLocal: string
): Promise<ResultadoUploadDrive> {
  const drive = obterClienteDriveAutenticado();

  const segmentosBase = DRIVE_BASE_PATH.split("/")
    .map((s) => s.trim())
    .filter(Boolean);
  const pastaEmpresa = sanitizarNomePastaDrive(nomeEmpresa);
  const todosSegmentos = [...segmentosBase, pastaEmpresa];

  const { id: pastaId, webViewLink: pastaUrl } = await garantirHierarquiaPastas(
    drive,
    todosSegmentos
  );

  const entradas = fs
    .readdirSync(pastaLocal, { withFileTypes: true })
    .filter((e) => e.isFile())
    .map((e) => e.name)
    .sort();

  const arquivosEnviados: string[] = [];

  for (const nomeArquivo of entradas) {
    const caminhoCompleto = path.join(pastaLocal, nomeArquivo);
    await enviarOuAtualizarArquivo(drive, pastaId, caminhoCompleto);
    arquivosEnviados.push(nomeArquivo);
  }

  return {
    pastaId,
    pastaUrl,
    caminhoLogico: `Meu Drive -> ${todosSegmentos.join(" -> ")}`,
    arquivosEnviados,
  };
}

export interface ResultadoScreenshotErroDrive {
  contador: number;
  nomeArquivo: string;
  pastaUrl: string;
  caminhoLogico: string;
}

export async function enviarScreenshotErroParaDrive(
  nomeEmpresa: string,
  caminhoPngLocal: string
): Promise<ResultadoScreenshotErroDrive> {
  const drive = obterClienteDriveAutenticado();

  const segmentosBase = DRIVE_BASE_PATH.split("/")
    .map((s) => s.trim())
    .filter(Boolean);
  const pastaEmpresa = sanitizarNomePastaDrive(nomeEmpresa);
  const todosSegmentos = [...segmentosBase, pastaEmpresa];

  const { id: pastaId, webViewLink: pastaUrl } = await garantirHierarquiaPastas(
    drive,
    todosSegmentos
  );

  // Descobre o próximo contador disponível: erro_0.png, erro_1.png, ...
  const listagem = await drive.files.list({
    q: `'${pastaId}' in parents and name contains 'erro_' and trashed = false`,
    fields: "files(id, name)",
    pageSize: 200,
  });

  let maiorIndice = -1;
  for (const arq of listagem.data.files ?? []) {
    const match = (arq.name ?? "").match(/^erro_(\d+)\.png$/i);
    if (match?.[1]) {
      const num = Number.parseInt(match[1], 10);
      if (Number.isInteger(num) && num > maiorIndice) {
        maiorIndice = num;
      }
    }
  }

  const contador = maiorIndice + 1;
  const nomeArquivo = `erro_${contador}.png`;

  await drive.files.create({
    requestBody: {
      name: nomeArquivo,
      parents: [pastaId],
    },
    media: {
      mimeType: "image/png",
      body: fs.createReadStream(caminhoPngLocal),
    },
    fields: "id, name",
  });

  return {
    contador,
    nomeArquivo,
    pastaUrl,
    caminhoLogico: `Meu Drive -> ${todosSegmentos.join(" -> ")} -> ${nomeArquivo}`,
  };
}

export async function baixarCurriculoDaVagaDoDrive(
  nomeEmpresa: string,
  caminhoDestinoLocal: string
): Promise<{ baixadoDoDrive: boolean; nomeArquivoDrive: string; pastaUrl: string }> {
  const drive = obterClienteDriveAutenticado();

  const segmentosBase = DRIVE_BASE_PATH.split("/")
    .map((s) => s.trim())
    .filter(Boolean);
  const pastaEmpresa = sanitizarNomePastaDrive(nomeEmpresa);
  const todosSegmentos = [...segmentosBase, pastaEmpresa];

  const { id: pastaId, webViewLink: pastaUrl } = await garantirHierarquiaPastas(
    drive,
    todosSegmentos
  );

  const listagem = await drive.files.list({
    q: `'${pastaId}' in parents and trashed = false`,
    fields: "files(id, name, modifiedTime)",
    orderBy: "modifiedTime desc",
    pageSize: 100,
  });

  const arquivos = listagem.data.files ?? [];
  const arqCurriculo = arquivos.find((f) => {
    const semAcento = removerAcentos(f.name ?? "").toLowerCase();
    return semAcento === "curriculo.pdf";
  });

  if (!arqCurriculo?.id) {
    throw new Error(
      `Arquivo "curriculo.pdf" não encontrado no Google Drive em: Meu Drive -> ${todosSegmentos.join(
        " -> "
      )}`
    );
  }

  fs.mkdirSync(path.dirname(caminhoDestinoLocal), { recursive: true });

  const resDownload = await drive.files.get(
    { fileId: arqCurriculo.id, alt: "media" },
    { responseType: "stream" }
  );

  await new Promise<void>((resolve, reject) => {
    const dest = fs.createWriteStream(caminhoDestinoLocal);
    resDownload.data
      .on("error", (err) => reject(err))
      .pipe(dest)
      .on("error", (err) => reject(err))
      .on("finish", () => resolve());
  });

  return {
    baixadoDoDrive: true,
    nomeArquivoDrive: arqCurriculo.name ?? "curriculo.pdf",
    pastaUrl,
  };
}

async function buscarSubpastaExistente(
  drive: drive_v3.Drive,
  parentId: string,
  nomePasta: string
): Promise<{ id: string; webViewLink: string } | null> {
  const pastas: drive_v3.Schema$File[] = [];
  let pageToken: string | undefined;

  do {
    const res = await drive.files.list({
      q: `'${parentId}' in parents and mimeType = 'application/vnd.google-apps.folder' and trashed = false`,
      fields: "nextPageToken, files(id, name, webViewLink)",
      pageSize: 200,
      pageToken,
    });
    pastas.push(...(res.data.files ?? []));
    pageToken = res.data.nextPageToken ?? undefined;
  } while (pageToken);

  const alvoLower = nomePasta.toLowerCase();
  const alvoSemAcento = removerAcentos(nomePasta).toLowerCase();

  const existente =
    pastas.find((p) => (p.name ?? "").toLowerCase() === alvoLower) ??
    pastas.find(
      (p) => removerAcentos(p.name ?? "").toLowerCase() === alvoSemAcento
    );

  if (!existente?.id) return null;

  return {
    id: existente.id,
    webViewLink:
      existente.webViewLink ??
      `https://drive.google.com/drive/folders/${existente.id}`,
  };
}

async function resolverHierarquiaPastasExistente(
  drive: drive_v3.Drive,
  segmentos: string[]
): Promise<{ id: string; webViewLink: string }> {
  let atualId = "root";
  let atualUrl = "https://drive.google.com/drive/my-drive";

  for (const seg of segmentos) {
    const limpo = seg.trim();
    if (!limpo) continue;
    const pasta = await buscarSubpastaExistente(drive, atualId, limpo);
    if (!pasta) {
      throw new Error(
        `Pasta "${limpo}" não encontrada no Google Drive ao resolver o caminho "${segmentos.join("/")}".`
      );
    }
    atualId = pasta.id;
    atualUrl = pasta.webViewLink;
  }

  return { id: atualId, webViewLink: atualUrl };
}

export interface ArquivoPerfilDrive {
  id: string;
  nome: string;
  caminhoRelativo: string;
  modifiedTime: string;
  mimeType?: string;
  size?: string;
}

export interface ArquivoPerfilDriveComConteudo extends ArquivoPerfilDrive {
  conteudo: string;
}

export async function listarArquivosPerfilDrive(
  caminhoDrive = DRIVE_PERFIL_PATH
): Promise<{ pastaUrl: string; arquivos: ArquivoPerfilDrive[] }> {
  const drive = obterClienteDriveAutenticado();
  const segmentos = caminhoDrive
    .split("/")
    .map((s) => s.trim())
    .filter(Boolean);

  const { id: pastaRaizId, webViewLink: pastaUrl } =
    await resolverHierarquiaPastasExistente(drive, segmentos);

  const arquivos: ArquivoPerfilDrive[] = [];

  async function percorrer(
    pastaId: string,
    prefixoRelativo: string,
    profundidade: number
  ): Promise<void> {
    let pageToken: string | undefined;

    do {
      const res = await drive.files.list({
        q: `'${pastaId}' in parents and trashed = false`,
        fields: "nextPageToken, files(id, name, mimeType, modifiedTime, size)",
        pageSize: 200,
        pageToken,
      });

      for (const item of res.data.files ?? []) {
        const nome = item.name?.trim();
        if (!item.id || !nome) continue;

        const caminhoRelativo = prefixoRelativo
          ? `${prefixoRelativo}/${nome}`
          : nome;

        if (item.mimeType === "application/vnd.google-apps.folder") {
          if (
            profundidade === 0 &&
            removerAcentos(nome).trim().toLowerCase() === "vagas"
          ) {
            continue;
          }
          await percorrer(item.id, caminhoRelativo, profundidade + 1);
          continue;
        }

        if (/\.(md|txt)$/i.test(nome)) {
          arquivos.push({
            id: item.id,
            nome,
            caminhoRelativo,
            modifiedTime: item.modifiedTime ?? "",
            mimeType: item.mimeType ?? undefined,
            size: item.size ?? undefined,
          });
        }
      }

      pageToken = res.data.nextPageToken ?? undefined;
    } while (pageToken);
  }

  await percorrer(pastaRaizId, "", 0);
  arquivos.sort((a, b) => a.caminhoRelativo.localeCompare(b.caminhoRelativo));

  return { pastaUrl, arquivos };
}

export async function baixarArquivosPerfilDrive(
  arquivos: ArquivoPerfilDrive[]
): Promise<ArquivoPerfilDriveComConteudo[]> {
  const drive = obterClienteDriveAutenticado();
  const resultado: ArquivoPerfilDriveComConteudo[] = [];

  for (const arq of arquivos) {
    const ehGoogleDocsEditor = Boolean(
      arq.mimeType?.startsWith("application/vnd.google-apps.")
    );
    const res = ehGoogleDocsEditor
      ? await drive.files.export(
          { fileId: arq.id, mimeType: "text/plain" },
          { responseType: "arraybuffer" }
        )
      : await drive.files.get(
          { fileId: arq.id, alt: "media" },
          { responseType: "arraybuffer" }
        );
    const raw = res.data as unknown;
    const conteudo =
      typeof raw === "string"
        ? raw
        : Buffer.isBuffer(raw)
        ? raw.toString("utf-8")
        : Buffer.from(raw as ArrayBuffer).toString("utf-8");

    resultado.push({
      ...arq,
      conteudo,
    });
  }

  return resultado;
}
