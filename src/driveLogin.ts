import "dotenv/config";
import http from "node:http";
import { execFile } from "node:child_process";
import {
  criarOAuth2Client,
  DRIVE_SCOPES,
  salvarTokenDrive,
  TOKEN_PATH,
} from "./drive.js";

const PORTA_CALLBACK = Number(process.env.GOOGLE_OAUTH_PORT) || 53682;
const REDIRECT_URI = `http://127.0.0.1:${PORTA_CALLBACK}/oauth2callback`;

function tentarAbrirNavegador(url: string): void {
  const comando =
    process.platform === "darwin"
      ? "open"
      : process.platform === "win32"
      ? "cmd"
      : "xdg-open";

  const args = process.platform === "win32" ? ["/c", "start", "", url] : [url];
  execFile(comando, args, () => {
    // Silencioso caso esteja em ambiente sem interface gráfica
  });
}

async function autenticarGoogleDrive(): Promise<void> {
  const oauth2Client = criarOAuth2Client(REDIRECT_URI);

  const authUrl = oauth2Client.generateAuthUrl({
    access_type: "offline",
    prompt: "consent",
    scope: DRIVE_SCOPES,
  });

  console.log("\n========================================================");
  console.log("Autenticação OAuth2 do Google Drive");
  console.log("========================================================\n");
  console.log("Abra o link abaixo no navegador e autorize o acesso:\n");
  console.log(authUrl);
  console.log(`\nAguardando retorno em ${REDIRECT_URI} ...\n`);

  tentarAbrirNavegador(authUrl);

  const codigo = await new Promise<string>((resolve, reject) => {
    const server = http.createServer((req, res) => {
      try {
        const reqUrl = new URL(req.url ?? "/", REDIRECT_URI);
        if (reqUrl.pathname !== "/oauth2callback") {
          res.writeHead(404);
          res.end("Not found");
          return;
        }

        const erro = reqUrl.searchParams.get("error");
        if (erro) {
          res.writeHead(400, { "Content-Type": "text/html; charset=utf-8" });
          res.end(`<h2>Autorização recusada: ${erro}</h2>`);
          server.close();
          reject(new Error(`Autorização OAuth recusada: ${erro}`));
          return;
        }

        const code = reqUrl.searchParams.get("code");
        if (!code) {
          res.writeHead(400, { "Content-Type": "text/html; charset=utf-8" });
          res.end("<h2>Parâmetro 'code' ausente na resposta.</h2>");
          return;
        }

        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
        res.end(
          "<h2>Google Drive conectado com sucesso!</h2><p>Você já pode fechar esta aba e voltar ao terminal.</p>"
        );
        server.close();
        resolve(code);
      } catch (err) {
        server.close();
        reject(err);
      }
    });

    server.on("error", (err) => reject(err));
    server.listen(PORTA_CALLBACK, "127.0.0.1");
  });

  const { tokens } = await oauth2Client.getToken(codigo);
  salvarTokenDrive(tokens as unknown as Record<string, unknown>);

  console.log(`Token salvo com sucesso em: ${TOKEN_PATH}`);
  console.log("Agora o 'npm run gerar' enviará os arquivos automaticamente para o seu Google Drive!");
}

autenticarGoogleDrive().catch((err) => {
  console.error(
    "\nErro na autenticação do Google Drive:",
    err instanceof Error ? err.message : err
  );
  process.exit(1);
});
