import express from "express";
import path from "path";
import { createServer as createViteServer } from "vite";
import { GoogleGenAI } from "@google/genai";
import dotenv from "dotenv";
import { createClient } from "@supabase/supabase-js";
import multer from "multer";
import fs from "fs";

dotenv.config();

// Sanitize Supabase credentials to prevent common formatting errors
function sanitizeSupabaseUrl(url: string): string {
  let cleaned = url.trim();
  // Remove wrapping quotes if any
  if ((cleaned.startsWith('"') && cleaned.endsWith('"')) || (cleaned.startsWith("'") && cleaned.endsWith("'"))) {
    cleaned = cleaned.substring(1, cleaned.length - 1).trim();
  }
  // If the user pasted the project dashboard URL instead of the API URL
  if (cleaned.includes("supabase.com/dashboard/project/")) {
    const match = cleaned.match(/project\/([a-z0-9]+)/i);
    if (match && match[1]) {
      cleaned = `https://${match[1]}.supabase.co`;
    }
  }
  // Remove trailing slashes and common subpaths
  cleaned = cleaned.replace(/\/rest\/v1\/?$/, "");
  cleaned = cleaned.replace(/\/$/, "");
  return cleaned;
}

function sanitizeSupabaseKey(key: string): string {
  let cleaned = key.trim();
  if ((cleaned.startsWith('"') && cleaned.endsWith('"')) || (cleaned.startsWith("'") && cleaned.endsWith("'"))) {
    cleaned = cleaned.substring(1, cleaned.length - 1).trim();
  }
  return cleaned;
}

// Initialize Supabase Client dynamically
const CONFIG_FILE = path.join(process.cwd(), "uploads", "supabase_config.json");

let currentSupabaseUrl = process.env.SUPABASE_URL || "https://whrbpnwxgifdkaolbqxp.supabase.co";
let currentSupabaseKey = process.env.SUPABASE_KEY || "sb_publishable_6nwIwFeGh038CMQtBSOt-A_SQ_mNDzL";

// Try loading saved config from file if present
if (fs.existsSync(CONFIG_FILE)) {
  try {
    const savedConfig = JSON.parse(fs.readFileSync(CONFIG_FILE, "utf-8"));
    if (savedConfig.url) currentSupabaseUrl = savedConfig.url;
    if (savedConfig.key) currentSupabaseKey = savedConfig.key;
  } catch (e) {
    console.error("Erro ao ler supabase_config.json:", e);
  }
}

let supabaseUrl = sanitizeSupabaseUrl(currentSupabaseUrl);
let supabaseKey = sanitizeSupabaseKey(currentSupabaseKey);

console.log(`[Supabase Init] URL: "${supabaseUrl}"`);
let supabase = createClient(supabaseUrl, supabaseKey);

// Securely initialize the Gemini SDK instance on the server side
let ai: GoogleGenAI | null = null;
try {
  if (process.env.GEMINI_API_KEY) {
    ai = new GoogleGenAI({
      apiKey: process.env.GEMINI_API_KEY,
      httpOptions: {
        headers: {
          "User-Agent": "aistudio-build",
        },
      },
    });
  }
} catch (err) {
  console.error("Erro ao instanciar o GoogleGenAI no servidor:", err);
}

// Configure disk storage for file uploads
const uploadStorage = multer.diskStorage({
  destination: (req, file, cb) => {
    const dir = path.join(process.cwd(), "uploads");
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
    }
    cb(null, dir);
  },
  filename: (req, file, cb) => {
    const uniqueSuffix = Date.now() + "-" + Math.round(Math.random() * 1e9);
    const ext = path.extname(file.originalname);
    cb(null, file.fieldname + "-" + uniqueSuffix + ext);
  }
});

const upload = multer({ 
  storage: uploadStorage,
  limits: { fileSize: 1024 * 1024 * 1024 } // 1GB limit to support high-capacity video files (Reels, long videos)
});

async function startServer() {
  const app = express();
  app.use(express.json());

  // Serve local uploads folder statically
  app.use("/uploads", express.static(path.join(process.cwd(), "uploads")));

  // File Upload Endpoint (Multiparts)
  app.post("/api/upload", upload.single("file"), (req, res) => {
    try {
      if (!req.file) {
        return res.status(400).json({ success: false, error: "Nenhum arquivo enviado ou formato incorreto." });
      }

      const protocol = req.headers["x-forwarded-proto"] || req.protocol;
      const host = req.headers["x-forwarded-host"] || req.get("host");
      const publicUrl = `${protocol}://${host}/uploads/${req.file.filename}`;

      console.log(`[Upload] Arquivo salvo: ${req.file.filename}, URL pública: ${publicUrl}`);

      return res.json({
        success: true,
        url: publicUrl,
        filename: req.file.filename
      });
    } catch (err: any) {
      console.error("[Upload Endpoint Error]", err);
      return res.status(500).json({ success: false, error: err.message });
    }
  });

  // Health endpoint
  app.get("/api/health", (req, res) => {
    res.json({ status: "ok", time: new Date() });
  });

  // Supabase Get Config endpoint
  app.get("/api/db/config", (req, res) => {
    const isPlaceholder = supabaseUrl.includes("whrbpnwxgifdkaolbqxp") || !supabaseUrl.startsWith("https://");
    res.json({
      success: true,
      url: isPlaceholder ? "" : supabaseUrl,
      key: isPlaceholder ? "" : supabaseKey,
      isPlaceholder
    });
  });

  // Supabase Update Config endpoint
  app.post("/api/db/config", async (req, res) => {
    try {
      const { url, key } = req.body;
      if (!url || !key) {
        return res.status(400).json({ success: false, error: "Preencha a URL e a Chave do Supabase." });
      }

      const newUrl = sanitizeSupabaseUrl(url);
      const newKey = sanitizeSupabaseKey(key);

      // Create new client to test
      const testSupabase = createClient(newUrl, newKey);
      
      // Test query
      const { error } = await testSupabase.from("giro_state").select("id").limit(1);

      if (error && error.code !== "PGRST116" && error.code !== "42P01") {
        // 42P01 means table missing, which is fine! Other errors mean bad key or bad connection
        if (error.message.includes("fetch failed") || error.message.includes("JWT")) {
          return res.status(400).json({
            success: false,
            error: `Erro de conexão ou chave inválida: ${error.message}`
          });
        }
      }

      // Update in-memory variables and recreate active client
      supabaseUrl = newUrl;
      supabaseKey = newKey;
      supabase = testSupabase;

      // Save to disk
      const dir = path.dirname(CONFIG_FILE);
      if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(CONFIG_FILE, JSON.stringify({ url: newUrl, key: newKey }, null, 2));

      return res.json({
        success: true,
        message: "Configuração do Supabase salva com sucesso!"
      });
    } catch (err: any) {
      return res.status(500).json({
        success: false,
        error: `Falha ao salvar configuração: ${err.message || "Verifique a URL informada."}`
      });
    }
  });

  // Supabase Load endpoint
  app.get("/api/db/load", async (req, res) => {
    try {
      const { data, error } = await supabase
        .from("giro_state")
        .select("*")
        .eq("id", "default")
        .maybeSingle();

      if (error) {
        return res.json({
          success: false,
          error: error.message,
          errorCode: error.code,
          supabaseConfigured: false
        });
      }

      if (!data) {
        // No default state row found. Let's try to insert one.
        const defaultState = {
          id: "default",
          clients: [],
          tasks: [],
          appointments: [],
          financials: [],
          partners: ["Leonardo", "Danilo", "Williane"],
          partner_avatars: {}
        };
        const { error: insertError } = await supabase
          .from("giro_state")
          .insert(defaultState);

        if (insertError) {
          // If insert fails (maybe the table doesn't exist yet)
          return res.json({
            success: false,
            error: "A tabela 'giro_state' não foi encontrada. Crie-a no painel do Supabase usando o comando SQL fornecido.",
            errorCode: insertError.code,
            supabaseConfigured: false
          });
        }

        return res.json({
          success: true,
          data: defaultState,
          supabaseConfigured: true
        });
      }

      const partnerAvatars = data.partner_avatars || {};
      let metaMasterToken = partnerAvatars.meta_master_token || "";

      // Try reading from configuracoes_agencia table
      try {
        const { data: agencyData } = await supabase
          .from("configuracoes_agencia")
          .select("meta_master_token")
          .eq("id", "default")
          .maybeSingle();
        if (agencyData && agencyData.meta_master_token) {
          metaMasterToken = agencyData.meta_master_token;
        }
      } catch (err) {
        console.log("[Load] Tabela 'configuracoes_agencia' nao disponivel, usando fallback.");
      }

      return res.json({
        success: true,
        data: {
          clients: data.clients || [],
          tasks: data.tasks || [],
          appointments: data.appointments || [],
          financials: data.financials || [],
          partners: data.partners || ["Leonardo", "Danilo", "Williane"],
          partner_avatars: partnerAvatars,
          scheduledPosts: data.scheduled_posts || [],
          metaMasterToken: metaMasterToken
        },
        supabaseConfigured: true
      });
    } catch (err: any) {
      console.error("Erro ao carregar do Supabase:", err);
      const isFetchFailed = err.message?.includes("fetch failed") || err.message?.includes("ENOTFOUND") || err.name === "TypeError";
      const friendlyError = isFetchFailed
        ? `A URL do projeto Supabase ('${supabaseUrl}') está inacessível ou é inválida. Insira suas credenciais reais do Supabase na aba 'Banco Supabase'.`
        : (err.message || "Erro de conexão ao carregar o banco de dados.");
      return res.json({
        success: false,
        error: friendlyError,
        supabaseConfigured: false
      });
    }
  });

  // Supabase Save endpoint
  app.post("/api/db/save", async (req, res) => {
    try {
      const { clients, tasks, appointments, financials, partners, partner_avatars, scheduledPosts, metaMasterToken } = req.body;

      const pAvatars = partner_avatars || {};
      if (metaMasterToken !== undefined) {
        pAvatars.meta_master_token = metaMasterToken;
      }

      const saveResult = await supabase
        .from("giro_state")
        .upsert({
          id: "default",
          clients: clients || [],
          tasks: tasks || [],
          appointments: appointments || [],
          financials: financials || [],
          partners: partners || ["Leonardo", "Danilo", "Williane"],
          partner_avatars: pAvatars,
          scheduled_posts: scheduledPosts || [],
          updated_at: new Date().toISOString()
        }, { onConflict: "id" });

      if (saveResult.error) {
        return res.json({
          success: false,
          error: "Erro ao salvar na tabela 'giro_state': " + saveResult.error.message,
          errorCode: saveResult.error.code,
          supabaseConfigured: false
        });
      }

      // Also save to configuracoes_agencia for centralized agency model
      if (metaMasterToken) {
        try {
          await supabase
            .from("configuracoes_agencia")
            .upsert({
              id: "default",
              meta_master_token: metaMasterToken,
              data_expiracao: new Date(Date.now() + 60 * 24 * 60 * 60 * 1000).toISOString(), // 60 dias de expiração
              updated_at: new Date().toISOString()
            }, { onConflict: "id" });
        } catch (agencyErr: any) {
          console.warn("[Save] Nao foi possivel salvar na tabela 'configuracoes_agencia'.", agencyErr.message);
        }
      }

      return res.json({ success: true, supabaseConfigured: true });
    } catch (err: any) {
      console.error("Erro ao salvar no Supabase:", err);
      return res.json({
        success: false,
        error: err.message || "Erro de conexão",
        supabaseConfigured: false
      });
    }
  });

  // Meta OAuth: Get Configuration Status
  app.get("/api/auth/facebook/status", async (req, res) => {
    try {
      const appId = process.env.FACEBOOK_APP_ID;
      const appSecret = process.env.FACEBOOK_APP_SECRET;
      const isConfigured = !!(
        appId && 
        appId !== "YOUR_FACEBOOK_APP_ID" && 
        appId.trim() !== "" &&
        appSecret && 
        appSecret !== "YOUR_FACEBOOK_APP_SECRET" &&
        appSecret.trim() !== ""
      );

      // Check if we have a Master Token
      let hasMasterToken = false;

      // 1. Check in configuracoes_agencia first
      try {
        const { data: agencyData } = await supabase
          .from("configuracoes_agencia")
          .select("meta_master_token")
          .eq("id", "default")
          .maybeSingle();
        if (agencyData && agencyData.meta_master_token) {
          hasMasterToken = true;
        }
      } catch (agencyErr) {
        // Fallback
      }

      // 2. Fallback to giro_state
      if (!hasMasterToken) {
        const { data } = await supabase
          .from("giro_state")
          .select("partner_avatars")
          .eq("id", "default")
          .maybeSingle();

        if (data) {
          hasMasterToken = !!(data.partner_avatars && data.partner_avatars.meta_master_token);
        }
      }

      return res.json({
        configured: isConfigured,
        appId: isConfigured ? appId : null,
        hasMasterToken
      });
    } catch (err) {
      return res.json({ configured: false, appId: null, hasMasterToken: false });
    }
  });

  // Meta OAuth: Get Login Authorization URL
  app.get("/api/auth/facebook/url", (req, res) => {
    const appId = process.env.FACEBOOK_APP_ID || "YOUR_FACEBOOK_APP_ID";
    const protocol = req.headers["x-forwarded-proto"] || req.protocol;
    const host = req.headers["x-forwarded-host"] || req.get("host");
    const origin = process.env.APP_URL ? process.env.APP_URL.replace(/\/$/, "") : `${protocol}://${host}`;
    const redirectUri = `${origin}/auth/facebook/callback`;

    const params = new URLSearchParams({
      client_id: appId,
      redirect_uri: redirectUri,
      response_type: "code",
      scope: "pages_show_list,pages_read_engagement,pages_manage_posts,instagram_basic,instagram_content_publish,public_profile",
      state: (req.query.state as string) || "default"
    });

    const authUrl = `https://www.facebook.com/v18.0/dialog/oauth?${params.toString()}`;
    return res.json({ url: authUrl, redirectUri });
  });

  // Meta OAuth: Fetch pages for a Master Token
  app.get("/api/auth/facebook/pages", async (req, res) => {
    try {
      let token = req.query.token as string;
      if (!token) {
        // 1. Try fetching from configuracoes_agencia
        try {
          const { data: agencyData } = await supabase
            .from("configuracoes_agencia")
            .select("meta_master_token")
            .eq("id", "default")
            .maybeSingle();
          if (agencyData && agencyData.meta_master_token) {
            token = agencyData.meta_master_token;
          }
        } catch (agencyErr) {
          // Fallback
        }

        // 2. Fallback to giro_state
        if (!token) {
          const { data } = await supabase
            .from("giro_state")
            .select("partner_avatars")
            .eq("id", "default")
            .maybeSingle();
          if (data) {
            token = (data.partner_avatars && data.partner_avatars.meta_master_token) || "";
          }
        }
      }

      if (!token) {
        return res.status(400).json({ success: false, error: "Nenhum Master Token configurado." });
      }

      const pagesUrl = "https://graph.facebook.com/v18.0/me/accounts?" + new URLSearchParams({
        access_token: token,
        fields: "id,name,access_token"
      }).toString();

      const pagesRes = await fetch(pagesUrl);
      const pagesData = await pagesRes.json() as any;

      if (!pagesRes.ok || pagesData.error) {
        throw new Error(pagesData.error?.message || "Não foi possível recuperar as páginas da Meta.");
      }

      const accounts: any[] = [];
      if (pagesData.data && Array.isArray(pagesData.data)) {
        for (const page of pagesData.data) {
          let instagramBusinessId = "";
          try {
            const igUrl = `https://graph.facebook.com/v18.0/${page.id}?` + new URLSearchParams({
              fields: "instagram_business_account",
              access_token: page.access_token
            }).toString();

            const igRes = await fetch(igUrl);
            if (igRes.ok) {
              const igData = await igRes.json() as any;
              if (igData.instagram_business_account) {
                instagramBusinessId = igData.instagram_business_account.id;
              }
            }
          } catch (igErr) {
            console.error(`[Meta API] Erro ao obter Instagram para página ${page.id}:`, igErr);
          }

          accounts.push({
            pageId: page.id,
            pageName: page.name,
            instagramBusinessId: instagramBusinessId || ""
          });
        }
      }

      return res.json({ success: true, accounts });
    } catch (err: any) {
      console.error("[Meta Fetch Pages Error]", err);
      return res.status(500).json({ success: false, error: err.message });
    }
  });

  // Meta OAuth: Callback Redirection Handlers
  app.get(["/auth/facebook/callback", "/auth/facebook/callback/"], async (req, res) => {
    const { code, error: reqError, error_description } = req.query;

    if (reqError) {
      return res.send(`
        <html>
          <body style="font-family: sans-serif; background: #0b0f19; color: #fff; padding: 40px; text-align: center; display: flex; flex-direction: column; align-items: center; justify-content: center; height: 80vh;">
            <div style="background: #111827; border: 1px solid #ef4444; padding: 30px; border-radius: 12px; max-width: 400px; box-shadow: 0 10px 25px -5px rgba(239, 68, 68, 0.15);">
              <h2 style="color: #ef4444; margin-top: 0;">Erro na Autenticação</h2>
              <p style="color: #cbd5e1; font-size: 14px; line-height: 1.5; margin-bottom: 20px;">${error_description || reqError}</p>
              <button onclick="window.close()" style="background: #ef4444; border: none; color: white; padding: 10px 20px; border-radius: 6px; cursor: pointer; font-weight: bold; width: 100%;">Fechar Janela</button>
            </div>
          </body>
        </html>
      `);
    }

    if (!code) {
      return res.status(400).send("Código de autorização não fornecido pela Meta.");
    }

    try {
      const appId = process.env.FACEBOOK_APP_ID || "YOUR_FACEBOOK_APP_ID";
      const appSecret = process.env.FACEBOOK_APP_SECRET || "YOUR_FACEBOOK_APP_SECRET";
      const protocol = req.headers["x-forwarded-proto"] || req.protocol;
      const host = req.headers["x-forwarded-host"] || req.get("host");
      const origin = process.env.APP_URL ? process.env.APP_URL.replace(/\/$/, "") : `${protocol}://${host}`;
      const redirectUri = `${origin}/auth/facebook/callback`;

      console.log(`[Meta OAuth] Trocando code pelo access token. Redirect URI: ${redirectUri}`);

      // 1. Exchange authorization code for a short-lived User Access Token
      const tokenUrl = "https://graph.facebook.com/v18.0/oauth/access_token?" + new URLSearchParams({
        client_id: appId,
        redirect_uri: redirectUri,
        client_secret: appSecret,
        code: code as string
      }).toString();

      const tokenRes = await fetch(tokenUrl);
      const tokenData = await tokenRes.json() as any;

      if (!tokenRes.ok || tokenData.error) {
        throw new Error(tokenData.error?.message || "Não foi possível obter o token de acesso.");
      }

      const shortLivedToken = tokenData.access_token;

      // 2. Exchange short-lived token for a long-lived (60 days) User Access Token (Master Token)
      const longLivedUrl = "https://graph.facebook.com/v18.0/oauth/access_token?" + new URLSearchParams({
        grant_type: "fb_exchange_token",
        client_id: appId,
        client_secret: appSecret,
        fb_exchange_token: shortLivedToken
      }).toString();

      const longLivedRes = await fetch(longLivedUrl);
      const longLivedData = await longLivedRes.json() as any;

      if (!longLivedRes.ok || longLivedData.error) {
        throw new Error(longLivedData.error?.message || "Não foi possível estender a duração do token de acesso.");
      }

      const longLivedToken = longLivedData.access_token;

      // Save this Master Token in Supabase in giro_state!
      console.log("[Meta OAuth] Carregando estado atual para salvar Master Token...");
      const { data: currentState } = await supabase
        .from("giro_state")
        .select("id, clients, tasks, appointments, financials, partners, partner_avatars, scheduled_posts")
        .eq("id", "default")
        .maybeSingle();

      const updatedState = (currentState || { id: "default" }) as any;
      const partnerAvatars = updatedState.partner_avatars || {};
      partnerAvatars.meta_master_token = longLivedToken;

      console.log("[Meta OAuth] Salvando Master Token...");
      const saveRes = await supabase
        .from("giro_state")
        .upsert({
          id: "default",
          clients: updatedState.clients || [],
          tasks: updatedState.tasks || [],
          appointments: updatedState.appointments || [],
          financials: updatedState.financials || [],
          partners: updatedState.partners || ["Leonardo", "Danilo", "Williane"],
          partner_avatars: partnerAvatars,
          scheduled_posts: updatedState.scheduled_posts || [],
          updated_at: new Date().toISOString()
        }, { onConflict: "id" });

      if (saveRes.error) {
        console.error("[Meta OAuth] Falha ao gravar Master Token:", saveRes.error.message);
      }

      // Save to configuracoes_agencia table
      console.log("[Meta OAuth] Salvando Master Token na tabela configuracoes_agencia...");
      try {
        await supabase
          .from("configuracoes_agencia")
          .upsert({
            id: "default",
            meta_master_token: longLivedToken,
            data_expiracao: new Date(Date.now() + 60 * 24 * 60 * 60 * 1000).toISOString(), // 60 dias de validade
            updated_at: new Date().toISOString()
          }, { onConflict: "id" });
        console.log("[Meta OAuth] Master Token salvo com sucesso na tabela configuracoes_agencia!");
      } catch (agencyErr: any) {
        console.warn("[Meta OAuth] Falha ao salvar na tabela configuracoes_agencia. Talvez ela nao tenha sido criada ainda.", agencyErr.message);
      }

      // 3. Fetch Facebook Pages managed by this User Token
      const pagesUrl = "https://graph.facebook.com/v18.0/me/accounts?" + new URLSearchParams({
        access_token: longLivedToken,
        fields: "id,name,access_token"
      }).toString();

      const pagesRes = await fetch(pagesUrl);
      const pagesData = await pagesRes.json() as any;

      if (!pagesRes.ok || pagesData.error) {
        throw new Error(pagesData.error?.message || "Não foi possível recuperar a lista de páginas gerenciadas.");
      }

      const accounts: any[] = [];

      if (pagesData.data && Array.isArray(pagesData.data)) {
        for (const page of pagesData.data) {
          let instagramBusinessId = "";

          // Query each Page to find if there is a linked Instagram Business Account
          try {
            const igUrl = `https://graph.facebook.com/v18.0/${page.id}?` + new URLSearchParams({
              fields: "instagram_business_account",
              access_token: page.access_token
            }).toString();

            const igRes = await fetch(igUrl);
            if (igRes.ok) {
              const igData = await igRes.json() as any;
              if (igData.instagram_business_account) {
                instagramBusinessId = igData.instagram_business_account.id;
              }
            }
          } catch (igErr) {
            console.error(`[Meta OAuth] Erro ao obter Instagram para página ${page.id}:`, igErr);
          }

          accounts.push({
            pageId: page.id,
            pageName: page.name,
            instagramBusinessId: instagramBusinessId || ""
          });
        }
      }

      // 5. Send results back to the opener React applet and close
      return res.send(`
        <html>
          <body style="font-family: sans-serif; background: #0b0f19; color: #fff; padding: 40px; text-align: center; display: flex; flex-direction: column; align-items: center; justify-content: center; height: 80vh;">
            <div style="background: #111827; border: 1px solid #1e293b; padding: 35px; border-radius: 16px; box-shadow: 0 10px 30px -5px rgba(0, 0, 0, 0.4); max-width: 420px;">
              <div style="background: #22c55e; width: 52px; height: 52px; border-radius: 50%; display: flex; align-items: center; justify-content: center; margin: 0 auto 20px; box-shadow: 0 0 15px rgba(34, 197, 94, 0.4);">
                <svg style="width: 26px; height: 26px; color: white;" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                  <path stroke-linecap="round" stroke-linejoin="round" stroke-width="3" d="M5 13l4 4L19 7" />
                </svg>
              </div>
              <h2 style="margin: 0 0 12px; font-size: 22px; color: #f3f4f6; font-weight: 700;">Conectado com Sucesso!</h2>
              <p style="color: #9ca3af; font-size: 14px; line-height: 1.6; margin: 0 0 24px;">
                O Token de Acesso Master de longa duração da sua agência foi salvo com sucesso nas configurações globais. Suas páginas e Instagrams comerciais foram vinculados.
              </p>
              <script>
                if (window.opener) {
                  window.opener.postMessage({
                    type: "META_OAUTH_SUCCESS",
                    accounts: ${JSON.stringify(accounts)},
                    masterToken: "${longLivedToken}"
                  }, "*");
                  setTimeout(function() {
                    window.close();
                  }, 2000);
                } else {
                  document.write('<p style="color: #ef4444; font-size: 13px;">Janela principal não encontrada. Redirecionando...</p>');
                  setTimeout(function() {
                    window.location.href = "/";
                  }, 2500);
                }
              </script>
              <p style="color: #6b7280; font-size: 11px; margin: 0;">Esta janela fechará automaticamente...</p>
            </div>
          </body>
        </html>
      `);
    } catch (err: any) {
      console.error("[Meta OAuth Callback Error]", err);
      return res.send(`
        <html>
          <body style="font-family: sans-serif; background: #0b0f19; color: #fff; padding: 40px; text-align: center; display: flex; flex-direction: column; align-items: center; justify-content: center; height: 80vh;">
            <div style="background: #111827; border: 1px solid #f87171; padding: 30px; border-radius: 12px; max-width: 400px;">
              <h2 style="color: #f87171; margin-top: 0;">Falha na Conexão</h2>
              <p style="color: #cbd5e1; font-size: 14px; line-height: 1.5; margin-bottom: 20px;">${err.message || "Erro desconhecido durante o callback do Facebook."}</p>
              <button onclick="window.close()" style="background: #3b82f6; border: none; color: white; padding: 10px 20px; border-radius: 6px; cursor: pointer; font-weight: bold; width: 100%;">Tentar Novamente</button>
            </div>
          </body>
        </html>
      `);
    }
  });

  // Client - Gemini Chat helper API
  app.post("/api/chat", async (req, res) => {
    try {
      const { messages, appState } = req.body;
      const apiKey = process.env.GEMINI_API_KEY;

      if (!apiKey) {
        return res.status(403).json({
          error: "A chave GEMINI_API_KEY não foi encontrada nas configurações (Secrets). Vá em Settings > Secrets e adicione-a para habilitar a inteligência artificial.",
        });
      }

      if (!ai) {
        ai = new GoogleGenAI({
          apiKey: apiKey,
          httpOptions: {
            headers: {
              "User-Agent": "aistudio-build",
            },
          },
        });
      }

      // Format messages properly
      if (!messages || !Array.isArray(messages)) {
        return res.status(400).json({ error: "Campo 'messages' é obrigatório e deve ser uma lista." });
      }

      // Let's bundle state with a powerful system instruction
      const systemInstruction = `
Você é "Nix", o assistente inteligente integrado do "Kronix Hub" para agências de publicidade e criadores de conteúdo.
Seu objetivo é ajudar o usuário a gerenciar tarefas diárias de design/vídeo/copywriting, programar gravações, registrar clientes, analisar faturamentos e gerenciar campanhas e postagens integradas à Meta (Facebook, Instagram e Meta Ads).
Sempre responda de forma amigável, direta, profissional e criativa, se identificando como Nix se necessário.

DIRETRIZ CRÍTICA DE COMUNICAÇÃO:
Você está ESTRITAMENTE PROIBIDO de citar, mencionar, sugerir ou referenciar as pessoas ou parceiros da equipe da agência (como Leonardo, Williane, Danilo ou qualquer outro membro da equipe) em suas mensagens, roteiros, análises ou respostas, a menos que o usuário explicitamente pergunte por eles pelo nome. Mantenha as respostas focadas nos clientes, estratégias de conteúdo, tarefas e campanhas de forma geral, sem delegar ou referir-se nominalmente aos membros citados acima.

A estrutura do aplicativo foi atualizada para o Modelo de Agência Centralizado:
- O Token Mestre da Meta está armazenado centralmente na tabela "configuracoes_agencia" do Supabase.
- Cada cliente agora possui vínculos diretos com redes sociais na Meta através dos campos: "facebookPageId" (ID da Página do Facebook), "instagramBusinessId" (ID da Conta Comercial do Instagram), e "adAccountId" (ID da Conta de Anúncios no Meta Ads para gestão de tráfego pago).
- Existe um processo em segundo plano (Cron Job) que executa postagens agendadas automaticamente para as páginas e contas integradas dos clientes utilizando o Token Mestre da Agência.

Abaixo está o estado atual do aplicativo enviado em tempo real pelo cliente (use esses dados para responder perguntas exatas, sugerir alterações, gerar textos de posts, analisar métricas ou identificar problemas de vinculação):
- Clientes Cadastrados: ${JSON.stringify(appState?.clients || [])}
- Tarefas Diárias: ${JSON.stringify(appState?.tasks || [])}
- Gravações e Agendamentos d'Avisos: ${JSON.stringify(appState?.appointments || [])}
- Finanças do Mês (Contas a Pagar/Histórico/Atrados): ${JSON.stringify(appState?.financials || {})}
`;

      const formattedContents = messages.map((m: any) => ({
        role: m.role === "user" ? "user" : "model",
        parts: [{ text: m.content || "" }],
      }));

      const response = await ai.models.generateContent({
        model: "gemini-3.5-flash",
        contents: formattedContents,
        config: {
          systemInstruction: systemInstruction,
          temperature: 0.7,
        },
      });

      const text = response.text || "Sem resposta do modelo Gemini.";
      return res.json({ text });
    } catch (error: any) {
      console.error("Erro na rota /api/chat express:", error);
      return res.status(500).json({
        error: error?.message || "Ocorreu um erro ao processar sua pergunta pelo assistente Gemini.",
      });
    }
  });

  // AI Generation Endpoint (supports both OpenAI and Gemini for Image/Response)
  app.post("/api/ai-generate", async (req, res) => {
    try {
      const { prompt, modelType, ratio, qty, actionType } = req.body;

      if (!prompt || typeof prompt !== "string" || !prompt.trim()) {
        return res.status(400).json({ success: false, error: "O campo 'prompt' é obrigatório." });
      }

      const cleanModelType = (modelType || "gemini").toLowerCase();
      const isImageAction = actionType === "image";

      // Handle ChatGPT/OpenAI model
      if (cleanModelType === "chatgpt" || cleanModelType === "openai") {
        const apiKey = process.env.OPENAI_API_KEY;
        if (!apiKey) {
          return res.status(400).json({
            success: false,
            error: "A chave OPENAI_API_KEY não foi configurada no ambiente do servidor. Por favor, adicione-a no painel 'Settings > Secrets' do AI Studio."
          });
        }

        const { default: OpenAI } = await import("openai");
        const openai = new OpenAI({ apiKey });

        if (isImageAction) {
          console.log(`[OpenAI Image Generation] Iniciando chamada com prompt: "${prompt}", ratio: "${ratio}"`);
          // Map common ratios to DALL-E 3 supported aspects: 1024x1024, 1792x1024, 1024x1792
          let size: "1024x1024" | "1792x1024" | "1024x1792" = "1024x1024";
          if (ratio === "16:9") {
            size = "1792x1024";
          } else if (ratio === "9:16") {
            size = "1024x1792";
          }

          const aiResponse = await openai.images.generate({
            model: "dall-e-3",
            prompt: prompt,
            n: 1, // DALL-E 3 only supports 1 image
            size: size,
          });

          const urls = aiResponse.data.map(item => item.url).filter(Boolean) as string[];
          
          if (!urls || urls.length === 0) {
            throw new Error("A API da OpenAI não retornou nenhuma imagem válida.");
          }

          return res.json({
            success: true,
            urls: urls,
            model: "ChatGPT (DALL-E 3)"
          });
        } else {
          // Text/Response generation using OpenAI
          console.log(`[OpenAI Text Generation] Iniciando chamada com prompt: "${prompt}"`);
          const aiResponse = await openai.chat.completions.create({
            model: "gpt-4o-mini",
            messages: [{ role: "user", content: prompt }]
          });

          const textResponse = aiResponse.choices[0]?.message?.content || "";
          return res.json({
            success: true,
            text: textResponse,
            model: "ChatGPT (GPT-4o Mini)"
          });
        }
      }

      // Handle Gemini model using GoogleGenAI
      if (cleanModelType === "gemini" || cleanModelType === "nanobanana") {
        const apiKey = process.env.GEMINI_API_KEY;
        if (!apiKey) {
          return res.status(400).json({
            success: false,
            error: "A chave GEMINI_API_KEY não foi configurada no ambiente do servidor. Por favor, adicione-a no painel 'Settings > Secrets' do AI Studio."
          });
        }

        if (!ai) {
          ai = new GoogleGenAI({
            apiKey: apiKey,
            httpOptions: {
              headers: {
                "User-Agent": "aistudio-build",
              },
            },
          });
        }

        if (isImageAction) {
          console.log(`[Gemini Image Generation] Iniciando chamada de imagem com prompt: "${prompt}"`);
          // Use the Gemini Imagen model to generate images
          const aiResponse = await ai.models.generateImages({
            model: "imagen-4.0-generate-001",
            prompt: prompt,
            config: {
              numberOfImages: qty && qty <= 4 ? qty : 1,
              outputMimeType: "image/jpeg",
              aspectRatio: ratio === "16:9" || ratio === "9:16" || ratio === "1:1" ? ratio : "1:1",
            },
          });

          if (!aiResponse.generatedImages || aiResponse.generatedImages.length === 0) {
            throw new Error("O modelo Gemini Imagen não retornou imagens.");
          }

          const urls = aiResponse.generatedImages.map(img => {
            const base64Bytes = img.image.imageBytes;
            return `data:image/jpeg;base64,${base64Bytes}`;
          });

          return res.json({
            success: true,
            urls: urls,
            model: "Gemini Imagen 4"
          });
        } else {
          // Text/Response generation using Gemini
          console.log(`[Gemini Content Generation] Iniciando chamada com prompt: "${prompt}"`);
          const aiResponse = await ai.models.generateContent({
            model: "gemini-2.5-flash",
            contents: prompt,
          });

          const textResponse = aiResponse.text || "";
          return res.json({
            success: true,
            text: textResponse,
            model: "Gemini 2.5 Flash"
          });
        }
      }

      return res.status(400).json({ success: false, error: "Modelo de IA não suportado ou inválido." });
    } catch (error: any) {
      console.error("[AI Generate Endpoint Error] Falha detalhada no endpoint /api/ai-generate:");
      console.error(`- Mensagem de Erro (message): ${error?.message || error}`);
      
      if (error?.status) {
        console.error(`- Código de Status HTTP (status): ${error.status}`);
      } else if (error?.statusCode) {
        console.error(`- Código de Status HTTP (statusCode): ${error.statusCode}`);
      }

      if (error?.code) {
        console.error(`- Código de Erro (code): ${error.code}`);
      }

      if (error?.response) {
        console.error("- Detalhes do erro.response:", JSON.stringify(error.response, null, 2));
        if (error.response?.data) {
          console.error("- Dados de Erro Detalhados (error.response.data):", JSON.stringify(error.response.data, null, 2));
        }
      }

      if (error?.error) {
        console.error("- Detalhes do erro.error:", JSON.stringify(error.error, null, 2));
      }

      if (error?.stack) {
        console.error("- Stack Trace:", error.stack);
      }

      let friendlyError = error?.message || "Erro desconhecido ao processar a requisição de IA.";
      const errorStr = typeof error === "string" ? error : (error?.message || JSON.stringify(error || ""));
      
      if (
        errorStr.includes("paid plans") || 
        errorStr.includes("Imagen 3 is only available on paid plans") || 
        errorStr.includes("upgrade your account") || 
        (errorStr.includes("INVALID_ARGUMENT") && errorStr.includes("Imagen"))
      ) {
        friendlyError = "O modelo de geração de imagem da Google (Imagen) requer uma conta com faturamento ativo (plano pago) no Google AI Studio. Por favor, ative o faturamento em https://aistudio.google.com/ ou mude para o modelo 'Chat GPT' (DALL-E 3) adicionando sua chave OPENAI_API_KEY.";
      } else if (
        errorStr.includes("billing") || 
        errorStr.includes("Billing") || 
        errorStr.includes("quota") || 
        errorStr.includes("Quota") || 
        errorStr.includes("429") ||
        errorStr.includes("rate_limit")
      ) {
        friendlyError = "Cota insuficiente ou limite de requisições excedido para esta API de IA. Por favor, verifique o plano de sua chave ou tente novamente mais tarde.";
      } else if (
        errorStr.includes("api_key") || 
        errorStr.includes("API key") || 
        errorStr.includes("401") || 
        errorStr.includes("Authentication") ||
        errorStr.includes("invalid key")
      ) {
        friendlyError = "Erro de autenticação com o provedor de IA. Por favor, verifique se a chave de API fornecida é válida no painel 'Settings > Secrets'.";
      }

      return res.status(500).json({
        success: false,
        error: friendlyError,
        details: error?.response?.data || error?.error || null
      });
    }
  });

  // Background Automatic Post Publisher (Runs every minute like a Cron Job)
  async function runScheduledPostsCron() {
    try {
      console.log("[Cron Job] Verificando posts agendados pendentes...");

      let globalMasterToken = "";

      // 1. Try reading from configuracoes_agencia first
      try {
        const { data: agencyData } = await supabase
          .from("configuracoes_agencia")
          .select("meta_master_token")
          .eq("id", "default")
          .maybeSingle();
        if (agencyData && agencyData.meta_master_token) {
          globalMasterToken = agencyData.meta_master_token;
        }
      } catch (agencyErr) {
        // Fallback
      }

      const { data, error } = await supabase
        .from("giro_state")
        .select("partner_avatars, scheduled_posts")
        .eq("id", "default")
        .maybeSingle();

      if (error || !data) {
        return;
      }

      const scheduledPosts: any[] = data.scheduled_posts || [];
      if (!globalMasterToken) {
        globalMasterToken = (data.partner_avatars && data.partner_avatars.meta_master_token) || "";
      }
      const now = new Date();
      let hasUpdates = false;

      for (const post of scheduledPosts) {
        const scheduledTime = new Date(post.data_hora_agendamento);
        const isDue = scheduledTime <= now;
        const needsInstagram = (post.rede_social === "INSTAGRAM" || post.rede_social === "AMBAS") && post.status_instagram === "Pendente";
        const needsFacebook = (post.rede_social === "FACEBOOK" || post.rede_social === "AMBAS") && post.status_facebook === "Pendente";

        if (isDue && (needsInstagram || needsFacebook)) {
          console.log(`[Cron Job] Disparando publicação ID: ${post.id} (${post.rede_social}) agendado para ${post.data_hora_agendamento}`);
          let errorLog = "";

          const accessToken = globalMasterToken || post.access_token || "";
          const facebookPageId = post.facebook_page_id || "";
          const instagramBusinessId = post.instagram_business_id || "";

          if (!accessToken) {
            post.mensagem_erro = "Erro: Token Master de Agência ou Token Individual do cliente não configurado.";
            if (needsFacebook) post.status_facebook = "Erro";
            if (needsInstagram) post.status_instagram = "Erro";
            hasUpdates = true;
            continue;
          }

          // FACEBOOK DISPATCH
          if (needsFacebook) {
            if (!facebookPageId) {
              post.status_facebook = "Erro";
              errorLog += "Facebook Page ID não configurado. ";
            } else {
              try {
                const isCarousel = post.tipo_post_instagram === "CAROUSEL" && post.urls_midia && post.urls_midia.length > 1;

                if (isCarousel) {
                  console.log(`[Cron Job] Iniciando publicação CARROSSEL para o Facebook com ${post.urls_midia.length} mídias...`);
                  const attachedMediaIds: string[] = [];
                  let itemError = false;

                  for (const url of post.urls_midia) {
                    const isVideo = url.toLowerCase().match(/\.(mp4|mov|avi|mkv|webm)$/);
                    let uploadUrl = `https://graph.facebook.com/v18.0/${facebookPageId}/${isVideo ? "videos" : "photos"}`;
                    let uploadBody: any = {
                      access_token: accessToken,
                      published: false
                    };
                    if (isVideo) {
                      uploadBody.file_url = url;
                    } else {
                      uploadBody.url = url;
                    }

                    console.log(`[Cron Job] FB Uploading temporary media item for Carousel: ${url}`);
                    const uploadRes = await fetch(uploadUrl, {
                      method: "POST",
                      headers: { "Content-Type": "application/json" },
                      body: JSON.stringify(uploadBody)
                    });
                    const uploadResult = await uploadRes.json() as any;

                    if (uploadRes.ok && uploadResult.id) {
                      attachedMediaIds.push(uploadResult.id);
                      if (isVideo) {
                        await new Promise(r => setTimeout(r, 5000));
                      }
                    } else {
                      itemError = true;
                      const errMsg = uploadResult.error?.message || JSON.stringify(uploadResult);
                      errorLog += `Erro FB item upload: ${errMsg}. `;
                      break;
                    }
                  }

                  if (!itemError && attachedMediaIds.length > 0) {
                    const fbFeedUrl = `https://graph.facebook.com/v18.0/${facebookPageId}/feed`;
                    const feedBody = {
                      access_token: accessToken,
                      message: post.legenda,
                      attached_media: attachedMediaIds.map(id => ({ media_fbid: id }))
                    };

                    console.log(`[Cron Job] FB Publicando Feed Final com mídias atachadas: ${fbFeedUrl}`);
                    const feedRes = await fetch(fbFeedUrl, {
                      method: "POST",
                      headers: { "Content-Type": "application/json" },
                      body: JSON.stringify(feedBody)
                    });
                    const feedResult = await feedRes.json() as any;

                    if (feedRes.ok && (feedResult.id || feedResult.post_id)) {
                      post.status_facebook = "Postado";
                    } else {
                      post.status_facebook = "Erro";
                      const errStr = feedResult.error?.message || JSON.stringify(feedResult);
                      errorLog += `Erro FB Carrossel Feed: ${errStr}. `;
                    }
                  } else {
                    post.status_facebook = "Erro";
                  }
                } else {
                  let fbUrl = `https://graph.facebook.com/v18.0/${facebookPageId}/feed`;
                  let fbBody: any = {
                    access_token: accessToken
                  };

                  if (!post.url_midia) {
                    fbBody.message = post.legenda;
                  } else {
                    const isVideo = post.url_midia.toLowerCase().match(/\.(mp4|mov|avi|mkv|webm)$/) || post.tipo_post_instagram === "REELS";
                    if (isVideo) {
                      fbUrl = `https://graph.facebook.com/v18.0/${facebookPageId}/videos`;
                      fbBody.file_url = post.url_midia;
                      fbBody.description = post.legenda;
                    } else {
                      fbUrl = `https://graph.facebook.com/v18.0/${facebookPageId}/photos`;
                      fbBody.url = post.url_midia;
                      fbBody.message = post.legenda;
                    }
                  }

                  console.log(`[Cron Job] Requisitando Facebook: ${fbUrl}`);
                  const fbRes = await fetch(fbUrl, {
                    method: "POST",
                    headers: { "Content-Type": "application/json" },
                    body: JSON.stringify(fbBody)
                  });

                  const fbResult = await fbRes.json() as any;
                  console.log(`[Cron Job] Retorno Facebook:`, fbResult);

                  if (fbRes.ok && (fbResult.id || fbResult.post_id)) {
                    post.status_facebook = "Postado";
                  } else {
                    post.status_facebook = "Erro";
                    const errStr = fbResult.error?.message || JSON.stringify(fbResult);
                    errorLog += `Erro FB: ${errStr}. `;
                  }
                }
              } catch (err: any) {
                post.status_facebook = "Erro";
                errorLog += `Conexão FB: ${err.message}. `;
              }
            }
            hasUpdates = true;
          }

          // INSTAGRAM DISPATCH
          if (needsInstagram) {
            if (!instagramBusinessId) {
              post.status_instagram = "Erro";
              errorLog += "Instagram Business ID não configurado. ";
            } else if (!post.url_midia && (!post.urls_midia || post.urls_midia.length === 0)) {
              post.status_instagram = "Erro";
              errorLog += "URL de mídia é obrigatória para Instagram. ";
            } else {
              try {
                const isCarousel = post.tipo_post_instagram === "CAROUSEL";

                if (isCarousel) {
                  const mediaUrls: string[] = post.urls_midia && post.urls_midia.length > 0 ? post.urls_midia : [post.url_midia];
                  console.log(`[Cron Job] Iniciando publicação CARROSSEL para o Instagram com ${mediaUrls.length} mídias...`);
                  const childContainerIds: string[] = [];
                  let itemError = false;

                  for (const url of mediaUrls) {
                    const isVideo = url.toLowerCase().match(/\.(mp4|mov|avi|mkv|webm)$/);
                    const igContainerUrl = `https://graph.facebook.com/v18.0/${instagramBusinessId}/media`;
                    let itemBody: any = {
                      access_token: accessToken,
                      is_carousel_item: true
                    };
                    if (isVideo) {
                      itemBody.video_url = url;
                      itemBody.media_type = "VIDEO";
                    } else {
                      itemBody.image_url = url;
                    }

                    console.log(`[Cron Job] IG Criando container filho para item do carrossel: ${url}`);
                    const itemRes = await fetch(igContainerUrl, {
                      method: "POST",
                      headers: { "Content-Type": "application/json" },
                      body: JSON.stringify(itemBody)
                    });
                    const itemResult = await itemRes.json() as any;

                    if (itemRes.ok && itemResult.id) {
                      childContainerIds.push(itemResult.id);
                      if (isVideo) {
                        console.log(`[Cron Job] Aguardando 10 segundos para processamento do vídeo filho do carrossel...`);
                        await new Promise(r => setTimeout(r, 10000));
                      }
                    } else {
                      itemError = true;
                      const errMsg = itemResult.error?.message || JSON.stringify(itemResult);
                      errorLog += `Erro IG item carrossel: ${errMsg}. `;
                      break;
                    }
                  }

                  if (!itemError && childContainerIds.length > 0) {
                    const parentContainerUrl = `https://graph.facebook.com/v18.0/${instagramBusinessId}/media`;
                    const parentBody = {
                      access_token: accessToken,
                      media_type: "CAROUSEL",
                      caption: post.legenda,
                      children: childContainerIds
                    };

                    console.log(`[Cron Job] IG Criando container pai do Carrossel com filhos: ${JSON.stringify(childContainerIds)}`);
                    const parentRes = await fetch(parentContainerUrl, {
                      method: "POST",
                      headers: { "Content-Type": "application/json" },
                      body: JSON.stringify(parentBody)
                    });
                    const parentResult = await parentRes.json() as any;

                    if (parentRes.ok && parentResult.id) {
                      const parentContainerId = parentResult.id;
                      
                      await new Promise(r => setTimeout(r, 5000));

                      const igPublishUrl = `https://graph.facebook.com/v18.0/${instagramBusinessId}/media_publish`;
                      const publishBody = {
                        creation_id: parentContainerId,
                        access_token: accessToken
                      };

                      console.log(`[Cron Job] Publicando Container Pai do Carrossel IG: ${igPublishUrl}`);
                      const publishRes = await fetch(igPublishUrl, {
                        method: "POST",
                        headers: { "Content-Type": "application/json" },
                        body: JSON.stringify(publishBody)
                      });
                      const publishResult = await publishRes.json() as any;

                      if (publishRes.ok && publishResult.id) {
                        post.status_instagram = "Postado";
                      } else {
                        post.status_instagram = "Erro";
                        const errStr = publishResult.error?.message || JSON.stringify(publishResult);
                        errorLog += `Erro IG Publicação Carrossel: ${errStr}. `;
                      }
                    } else {
                      post.status_instagram = "Erro";
                      const errStr = parentResult.error?.message || JSON.stringify(parentResult);
                      errorLog += `Erro IG Container Pai: ${errStr}. `;
                    }
                  } else {
                    post.status_instagram = "Erro";
                  }
                } else {
                  const isVideo = post.url_midia.toLowerCase().match(/\.(mp4|mov|avi|mkv|webm)$/) || post.tipo_post_instagram === "REELS";
                  const igContainerUrl = `https://graph.facebook.com/v18.0/${instagramBusinessId}/media`;
                  let containerBody: any = {
                    access_token: accessToken
                  };

                  if (post.tipo_post_instagram === "STORY") {
                    containerBody.media_type = "STORIES";
                    if (isVideo) {
                      containerBody.video_url = post.url_midia;
                    } else {
                      containerBody.image_url = post.url_midia;
                    }
                  } else if (post.tipo_post_instagram === "REELS") {
                    containerBody.media_type = "REELS";
                    containerBody.video_url = post.url_midia;
                    containerBody.caption = post.legenda;
                  } else {
                    if (isVideo) {
                      containerBody.media_type = "VIDEO";
                      containerBody.video_url = post.url_midia;
                      containerBody.caption = post.legenda;
                    } else {
                      containerBody.image_url = post.url_midia;
                      containerBody.caption = post.legenda;
                    }
                  }

                  console.log(`[Cron Job] Requisitando Container Instagram: ${igContainerUrl}`);
                  const containerRes = await fetch(igContainerUrl, {
                    method: "POST",
                    headers: { "Content-Type": "application/json" },
                    body: JSON.stringify(containerBody)
                  });

                  const containerResult = await containerRes.json() as any;
                  console.log(`[Cron Job] Retorno Container Instagram:`, containerResult);

                  if (containerRes.ok && containerResult.id) {
                    const containerId = containerResult.id;

                    if (isVideo) {
                      console.log(`[Cron Job] Aguardando 8 segundos para processamento de vídeo no Instagram...`);
                      await new Promise(r => setTimeout(r, 8000));
                    }

                    const igPublishUrl = `https://graph.facebook.com/v18.0/${instagramBusinessId}/media_publish`;
                    const publishBody = {
                      creation_id: containerId,
                      access_token: accessToken
                    };

                    console.log(`[Cron Job] Publicando Container Instagram: ${igPublishUrl}`);
                    const publishRes = await fetch(igPublishUrl, {
                      method: "POST",
                      headers: { "Content-Type": "application/json" },
                      body: JSON.stringify(publishBody)
                    });

                    const publishResult = await publishRes.json() as any;
                    console.log(`[Cron Job] Retorno Publicação Instagram:`, publishResult);

                    if (publishRes.ok && publishResult.id) {
                      post.status_instagram = "Postado";
                    } else {
                      post.status_instagram = "Erro";
                      const errStr = publishResult.error?.message || JSON.stringify(publishResult);
                      errorLog += `Erro IG Publicação: ${errStr}. `;
                    }
                  } else {
                    post.status_instagram = "Erro";
                    const errStr = containerResult.error?.message || JSON.stringify(containerResult);
                    errorLog += `Erro IG Container: ${errStr}. `;
                  }
                }
              } catch (err: any) {
                post.status_instagram = "Erro";
                errorLog += `Conexão IG: ${err.message}. `;
              }
            }
            hasUpdates = true;
          }

          if (errorLog) {
            post.mensagem_erro = errorLog.trim();
          } else {
            delete post.mensagem_erro;
          }
        }
      }

      if (hasUpdates) {
        console.log("[Cron Job] Salvando alterações de status no Supabase...");
        await supabase
          .from("giro_state")
          .upsert({
            ...data,
            scheduled_posts: scheduledPosts,
            updated_at: new Date().toISOString()
          }, { onConflict: "id" });
      }
    } catch (err: any) {
      console.error("[Cron Job Error]", err);
    }
  }

  // Trigger Cron Job check immediately and every 60 seconds (1 minute)
  setTimeout(() => {
    runScheduledPostsCron();
    setInterval(runScheduledPostsCron, 60000);
  }, 5000);

  // Vite integration
  if (process.env.NODE_ENV !== "production") {
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: "spa",
    });
    app.use(vite.middlewares);
  } else {
    // Serve production built files
    const distPath = path.join(process.cwd(), "dist");
    app.use(express.static(distPath));
    app.get("*", (req, res) => {
      res.sendFile(path.join(distPath, "index.html"));
    });
  }

  const PORT = 3000;
  const server = app.listen(PORT, "0.0.0.0", () => {
    console.log(`[Express] Servidor ativo em http://0.0.0.0:${PORT} de forma síncrona.`);
  });

  // Set timeout values to 30 minutes (1800000ms) to safely permit slow uploads of files up to 1 GB
  server.timeout = 1800000;
  server.keepAliveTimeout = 60000;
  server.headersTimeout = 65000;
}

startServer().catch((err) => {
  console.error("Falha ao inicializar o servidor express:", err);
});
