const $ = (s, root = document) => root.querySelector(s);
const $$ = (s, root = document) => [...root.querySelectorAll(s)];

function getGenericErrorMessage() {
  const isEn = (window.DrexierI18n && typeof window.DrexierI18n.getLanguage === "function" && window.DrexierI18n.getLanguage() === "en") ||
               localStorage.getItem("drexier_language") === "en";
  return isEn ? "An error occurred. Please try again." : "Ocorreu um erro. Tente novamente.";
}
window.getGenericErrorMessage = getGenericErrorMessage;

function getEmailReconnectMessage() {
  const isEn = (window.DrexierI18n && typeof window.DrexierI18n.getLanguage === "function" && window.DrexierI18n.getLanguage() === "en") ||
               localStorage.getItem("drexier_language") === "en";
  return isEn
    ? "The agent was paused. Disconnect and reconnect your email to resume the agent."
    : "O agente foi pausado. Desconecte e reconecte o e-mail para voltar o funcionamento do agente.";
}
window.getEmailReconnectMessage = getEmailReconnectMessage;

let isTokenNeedsReconnect = false;

const controlProcessingStates = new WeakMap();
let activeActionControl = null;
let recentActionControl = null;
const CONTROL_PROCESSING_MIN_MS = 180;
const CONTROL_PROCESSING_SETTLE_MS = 120;

function finishControlProcessing(control, state) {
  if (state.pendingRequests > 0) return;
  clearTimeout(state.finishTimer);
  const elapsed = performance.now() - state.startedAt;
  const delay = Math.max(
    CONTROL_PROCESSING_MIN_MS - elapsed,
    elapsed >= CONTROL_PROCESSING_MIN_MS ? CONTROL_PROCESSING_SETTLE_MS : 0
  );
  state.finishTimer = setTimeout(() => {
    if (controlProcessingStates.get(control) !== state || state.pendingRequests > 0) return;
    control.classList.remove("is-click-loading");
    if (state.previousAriaBusy === null) control.removeAttribute("aria-busy");
    else control.setAttribute("aria-busy", state.previousAriaBusy);
    controlProcessingStates.delete(control);
    if (recentActionControl === control) recentActionControl = null;
  }, delay);
}

function beginControlProcessing(control) {
  if (!control || controlProcessingStates.has(control)) return null;
  const state = {
    startedAt: performance.now(),
    pendingRequests: 0,
    finishTimer: null,
    previousAriaBusy: control.getAttribute("aria-busy")
  };
  controlProcessingStates.set(control, state);
  control.setAttribute("aria-busy", "true");
  requestAnimationFrame(() => {
    if (controlProcessingStates.get(control) === state) {
      control.classList.add("is-click-loading");
    }
  });
  return state;
}

function trackControlRequest(request, control = activeActionControl || recentActionControl) {
  const state = control ? controlProcessingStates.get(control) : null;
  if (!state) return request;

  clearTimeout(state.finishTimer);
  state.pendingRequests += 1;
  return Promise.resolve(request).finally(() => {
    state.pendingRequests = Math.max(0, state.pendingRequests - 1);
    finishControlProcessing(control, state);
  });
}

document.addEventListener("click", event => {
  const control = event.target instanceof Element
    ? event.target.closest("button, a[href], [role='button'], .clickable-card")
    : null;
  if (!control || control.disabled) return;
  if (controlProcessingStates.has(control)) {
    event.preventDefault();
    event.stopPropagation();
    return;
  }

  const state = beginControlProcessing(control);
  if (!state) return;
  activeActionControl = control;
  recentActionControl = control;
  queueMicrotask(() => {
    if (activeActionControl === control) activeActionControl = null;
    finishControlProcessing(control, state);
  });
}, true);
// Debounce helper para melhorar responsividade
function debounce(fn, delay = 250) {
  let timer;
  return function (...args) {
    clearTimeout(timer);
    timer = setTimeout(() => fn.apply(this, args), delay);
  };
}
// Throttle helper
function throttle(fn, limit = 200) {
  let inThrottle;
  return function (...args) {
    if (!inThrottle) {
      fn.apply(this, args);
      inThrottle = true;
      setTimeout(() => (inThrottle = false), limit);
    }
  };
}
const initialParams = new URLSearchParams(window.location.search);
if (initialParams.get("token")) {
  localStorage.setItem("drexier_token", initialParams.get("token"));
  try {
    window.history.replaceState({}, document.title, window.location.pathname);
  } catch (_) {}
}
let token = localStorage.getItem("drexier_token") || "";
if (token) {
  try { document.documentElement.classList.add("is-authenticated"); } catch (_) {}
}
let me = null, selectedContact = null, infoCache = [], activePage = localStorage.getItem("drexier_active_page") || "dashboard";
let livePollTimeoutId = null, isPollingActive = false;
let businessInfoRevision = 0, businessInfoLoadSequence = 0;
let currentAutomationLevel = localStorage.getItem("drexier_automation_level") || "full";
const conversationMessagesCache = {};

let currentExpandedCardId = null, currentEditingItemIndex = null;
let currentBusinessSubtab = "cards"; // "cards" | "training"
let currentUploadedFile = "";
let authChallengeTimer = null;
let authLockoutTimer = null;
let resetToken = null;

function saveAuthToken(tokenValue) {
  token = tokenValue;
  localStorage.setItem("drexier_token", token);
  document.documentElement.classList.add("is-authenticated");
}

function expireAuthSession() {
  if (!token) return;
  stopLivePolling();
  token = "";
  me = null;
  localStorage.removeItem("drexier_token");
  localStorage.removeItem("drexier_active_page");
  document.documentElement.classList.remove("is-authenticated");
  showAuth("login");
  const errEl = $("#auth-error");
  if (errEl) errEl.textContent = getGenericErrorMessage();
}

/* ==============================================================================
   PAYWALL SAAS — CONTROLO DE ACESSO POR ASSINATURA STRIPE
   hasActiveSub é a fonte única da verdade sobre o estado da subscrição.
   Atualizado a cada loadBillingStatus() — chamado no boot e em cada navegação.
   ============================================================================== */
let hasActiveSub = false; // Assume bloqueado até confirmação do servidor

/**
 * Verificação de paywall: bloqueia a ação e abre modal se sem subscrição ativa.
 * Usar antes de QUALQUER ação de escrita, upload, instrução ou integração.
 * @returns {boolean} true = pode prosseguir | false = bloqueado (modal aberto)
 */
function paywallCheck() {
  if (hasActiveSub) return true;
  openPaywallModal();
  return false;
}

function openPaywallModal() {
  const modal = $("#paywall-modal");
  if (modal) modal.classList.remove("hidden");
}

function closePaywallModal() {
  const modal = $("#paywall-modal");
  if (modal) modal.classList.add("hidden");
}

// Eventos do modal de paywall
// Listener mais rápido com captura onde possível
document.addEventListener("DOMContentLoaded", () => {
  // ==========================================================
  // SIDEBAR COLLAPSIBLE TOGGLE (250px <-> 76px)
  // ==========================================================
  const sidebar = $(".sidebar");
  const sidebarToggleBtn = $("#sidebar-toggle-btn");
  const isSidebarCollapsed = localStorage.getItem("drexier_sidebar_collapsed") === "true";

  if (isSidebarCollapsed && sidebar) {
    sidebar.classList.add("is-collapsed");
  }

  sidebarToggleBtn?.addEventListener("click", () => {
    if (!sidebar) return;
    const collapsed = sidebar.classList.toggle("is-collapsed");
    localStorage.setItem("drexier_sidebar_collapsed", collapsed ? "true" : "false");
  });

  // ==========================================================
  // DASHBOARD PERIOD TABS
  // ==========================================================
  $$("#dashboard-period-tabs .period-btn").forEach(btn => {
    btn.addEventListener("click", () => {
      $$("#dashboard-period-tabs .period-btn").forEach(b => b.classList.remove("active"));
      btn.classList.add("active");
      const period = btn.dataset.period;
      if (dashboardCacheData) {
        if (period === "today") {
          renderBars("#dashboard-chart", [
            { date: "24h anteriores", count: dashboardCacheData.yesterday_contacts ?? 0 },
            { date: "Últimas 24h", count: dashboardCacheData.today_contacts ?? 0 }
          ]);
        } else if (period === "7d") {
          const base = dashboardCacheData.total_contacts || 10;
          renderBars("#dashboard-chart", [
            { date: "D-6", count: Math.max(1, Math.round(base * 0.1)) },
            { date: "D-5", count: Math.max(1, Math.round(base * 0.15)) },
            { date: "D-4", count: Math.max(1, Math.round(base * 0.12)) },
            { date: "D-3", count: Math.max(1, Math.round(base * 0.2)) },
            { date: "D-2", count: Math.max(1, Math.round(base * 0.18)) },
            { date: "24h anteriores", count: dashboardCacheData.yesterday_contacts ?? 0 },
            { date: "Últimas 24h", count: dashboardCacheData.today_contacts ?? 0 }
          ]);
        } else if (period === "30d") {
          const base = dashboardCacheData.total_contacts || 20;
          renderBars("#dashboard-chart", [
            { date: "Sem 1", count: Math.max(2, Math.round(base * 0.2)) },
            { date: "Sem 2", count: Math.max(3, Math.round(base * 0.25)) },
            { date: "Sem 3", count: Math.max(4, Math.round(base * 0.3)) },
            { date: "Sem 4", count: Math.max(5, Math.round(base * 0.25)) }
          ]);
        }
      }
    });
  });

  // ==========================================================
  // AGENT STUDIO SUBTABS CONTROLLER
  // ==========================================================
  $$(".agent-studio-subtab").forEach(tab => {
    tab.addEventListener("click", () => {
      const targetId = tab.dataset.agentTab;
      $$(".agent-studio-subtab").forEach(t => t.classList.toggle("active", t === tab));
      $$(".agent-studio-card").forEach(c => {
        c.classList.toggle("hidden", c.id !== `agent-tab-${targetId}`);
      });
    });
  });

  $("#paywall-btn-close")?.addEventListener("click", closePaywallModal);
  $("#paywall-modal")?.addEventListener("click", (e) => {
    if (e.target === e.currentTarget) closePaywallModal();
  });
});

// Delegação global para garantir funcionamento dos botões de subscrição
document.addEventListener("click", (e) => {
  const target = e.target;
  if (target && target.id === "paywall-btn-subscribe") {
    e.preventDefault();
    (async () => {
      try {
        closePaywallModal();
        await navigate("settings");
        $$("[data-setting]").forEach(x => x.classList.toggle("active", x.dataset.setting === "billing"));
        $$(".setting-panel").forEach(x => x.classList.toggle("hidden", x.id !== "setting-billing"));
        await loadBillingStatus();
        await startStripeCheckout();
      } catch (err) {
        showNotice(err.message, true);
      }
    })();
    return;
  }
  if (target && (target.id === "btn-subscribe-plan" || target.closest("#btn-subscribe-plan"))) {
    e.preventDefault();
    startStripeCheckout();
    return;
  }
  if (target && target.id === "btn-goto-billing") {
    e.preventDefault();
    (async () => {
      try {
        await navigate("settings");
        $$("[data-setting]").forEach(x => x.classList.toggle("active", x.dataset.setting === "billing"));
        $$(".setting-panel").forEach(x => x.classList.toggle("hidden", x.id !== "setting-billing"));
        await loadBillingStatus();
      } catch (err) {
        showNotice(err.message, true);
      }
    })();
    return;
  }
  if (target && target.id === "paywall-overlay-activate") {
    e.preventDefault();
    (async () => {
      try {
        closePaywallModal();
        await navigate("settings");
        $$("[data-setting]").forEach(x => x.classList.toggle("active", x.dataset.setting === "billing"));
        $$(".setting-panel").forEach(x => x.classList.toggle("hidden", x.id !== "setting-billing"));
        await loadBillingStatus();
        await startStripeCheckout();
      } catch (err) {
        showNotice(err.message, true);
      }
    })();
    return;
  }
});

const kindNames = {
  productos: "Produtos e Preços",
  servicos: "Serviços e Procedimentos",
  horarios: "Horários de Atendimento",
  marcacoes: "Tempo e Regras de Marcações",
  pagamentos: "Formas de Pagamento e Faturação",
  campanhas: "Campanhas e Descontos",
  devolucoes: "Trocas, Devoluções e Garantia",
  entregas: "Envios, Prazos de Entrega e Fretes",
  faq: "Perguntas Frequentes (FAQ)",
  localizacao: "Localização e Morada",
  contactos: "Canais Oficiais de Contacto",
  regras_atendimento: "Regras de Suporte e Atendimento",
  personalizado: "Personalizado",
  treinamento: "Tópico de Treinamento"
};

const kindIcons = {
  productos: '<svg class="svg-icon" width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M21 16V8a2 2 0 0 0-1-1.73l-7-4a2 2 0 0 0-2 0l-7 4A2 2 0 0 0 3 8v8a2 2 0 0 0 1 1.73l7 4a2 2 0 0 0 2 0l7-4A2 2 0 0 0 21 16z"></path><polyline points="3.27 6.96 12 12.01 20.73 6.96"></polyline><line x1="12" y1="22.08" x2="12" y2="12"></line></svg>',
  servicos: '<svg class="svg-icon" width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="12" cy="12" r="3"></circle><path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 0 1 0 2.83 2 2 0 0 1-2.83 0l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-2 2 2 2 0 0 1-2-2v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 0 1-2.83 0 2 2 0 0 1 0-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1-2-2 2 2 0 0 1 2-2h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 0 1 0-2.83 2 2 0 0 1 2.83 0l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 2-2 2 2 0 0 1 2 2v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 0 1 2.83 0 2 2 0 0 1 0 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 0 1 2 2 2 2 0 0 1-2 2h-.09a1.65 1.65 0 0 0-1.51 1z"></path></svg>',
  horarios: '<svg class="svg-icon" width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="12" cy="12" r="10"></circle><polyline points="12 6 12 12 16 14"></polyline></svg>',
  marcacoes: '<svg class="svg-icon" width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><rect x="3" y="4" width="18" height="18" rx="2" ry="2"></rect><line x1="16" y1="2" x2="16" y2="6"></line><line x1="8" y1="2" x2="8" y2="6"></line><line x1="3" y1="10" x2="21" y2="10"></line></svg>',
  pagamentos: '<svg class="svg-icon" width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><rect x="1" y="4" width="22" height="16" rx="2" ry="2"></rect><line x1="1" y1="10" x2="23" y2="10"></line></svg>',
  campanhas: '<svg class="svg-icon" width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="12" cy="12" r="10"></circle><circle cx="12" cy="12" r="6"></circle><circle cx="12" cy="12" r="2"></circle></svg>',
  devolucoes: '<svg class="svg-icon" width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><polyline points="23 4 23 10 17 10"></polyline><polyline points="1 20 1 14 7 14"></polyline><path d="M3.51 9a9 9 0 0 1 14.85-3.36L23 10M1 14l4.64 4.36A9 9 0 0 0 20.49 15"></path></svg>',
  entregas: '<svg class="svg-icon" width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><rect x="1" y="3" width="15" height="13"></rect><polygon points="16 8 20 8 23 11 23 16 16 16 16 8"></polygon><circle cx="5.5" cy="18.5" r="2.5"></circle><circle cx="18.5" cy="18.5" r="2.5"></circle></svg>',
  faq: '<svg class="svg-icon" width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="12" cy="12" r="10"></circle><path d="M9.09 9a3 3 0 0 1 5.83 1c0 2-3 3-3 3"></path><line x1="12" y1="17" x2="12.01" y2="17"></line></svg>',
  localizacao: '<svg class="svg-icon" width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M21 10c0 7-9 13-9 13s-9-6-9-13a9 9 0 0 1 18 0z"></path><circle cx="12" cy="10" r="3"></circle></svg>',
  contactos: '<svg class="svg-icon" width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M22 16.92v3a2 2 0 0 1-2.18 2 19.79 19.79 0 0 1-8.63-3.07 19.5 19.5 0 0 1-6-6 19.79 19.79 0 0 1-3.07-8.67A2 2 0 0 1 4.11 2h3a2 2 0 0 1 2 1.72 12.84 12.84 0 0 0 .7 2.81 2 2 0 0 1-.45 2.11L8.09 9.91a16 16 0 0 0 6 6l1.27-1.27a2 2 0 0 1 2.11-.45 12.84 12.84 0 0 0 2.81.7A2 2 0 0 1 22 16.92z"></path></svg>',
  regras_atendimento: '<svg class="svg-icon" width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z"></path></svg>',
  personalizado: '<svg class="svg-icon" width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M17 3a2.828 2.828 0 1 1 4 4L7.5 20.5 2 22l1.5-5.5L17 3z"></path></svg>',
  treinamento: '<svg class="svg-icon" width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><rect x="4" y="4" width="16" height="16" rx="2"></rect><rect x="9" y="9" width="6" height="6"></rect><line x1="9" y1="1" x2="9" y2="4"></line><line x1="15" y1="1" x2="15" y2="4"></line><line x1="9" y1="20" x2="9" y2="23"></line><line x1="15" y1="20" x2="15" y2="23"></line></svg>'
};

const PRESET_BUSINESS_CARDS = [
  {
    kind: "productos",
    title: "Produtos e Preços",
    icon: "productos",
    category: "Catálogo & Vendas",
    description: "Nomes de produtos, variantes, tamanhos, cores, estoque e preços exatos.",
    hint: "Cadastre todos os seus produtos para que a IA informe preços e feche vendas com facilidade.",
    placeholders: {
      name: "Ex: Ténis Casual Branco ou Perfume Floral 100ml",
      price: "Ex: 49.90€ ou 85€",
      details: "Ex: Tamanhos do 36 ao 44, stock imediato, garantia de 2 anos"
    }
  },
  {
    kind: "servicos",
    title: "Serviços e Procedimentos",
    icon: "servicos",
    category: "Prestação de Serviços",
    description: "Tabela de serviços oferecidos, etapas de realização, duração e valores.",
    hint: "Detalhe como cada serviço é realizado e quanto custa para orientar os clientes.",
    placeholders: {
      name: "Ex: Consultoria Inicial ou Manutenção Preventiva",
      price: "Ex: 60€ / sessão ou Sob Consulta",
      details: "Ex: Duração aproximada de 45 minutos, inclui diagnóstico por escrito"
    }
  },
  {
    kind: "horarios",
    title: "Horários de Atendimento",
    icon: "horarios",
    category: "Funcionamento",
    description: "Dias da semana, horários de abertura e fecho, fins de semana e feriados.",
    hint: "Indique exatamente quando o negócio está aberto para que a IA nunca informe horários errados.",
    placeholders: {
      name: "Ex: Segunda a Sexta-feira",
      price: "Ex: 09:00 às 19:00",
      details: "Ex: Pausa de almoço das 13h às 14h. Sábados abertos das 09h às 13h"
    }
  },
  {
    kind: "pagamentos",
    title: "Formas de Pagamento e Faturação",
    icon: "pagamentos",
    category: "Financeiro",
    description: "Meios aceites (MBWay/Pix, Cartão, Transferência), parcelamento e dados para fatura.",
    hint: "Deixe claro os métodos de pagamento para acelerar o fechamento de pedidos.",
    placeholders: {
      name: "Ex: Cartão Multibanco / Crédito / MBWay",
      price: "Ex: Pagamento no ato ou em até 3x sem juros",
      details: "Ex: Emitimos fatura com NIF. Aceitamos transferências bancárias com envio de comprovativo"
    }
  },
  {
    kind: "campanhas",
    title: "Campanhas e Descontos",
    icon: "campanhas",
    category: "Promoções",
    description: "Promoções sazonais vigentes, cupons de desconto válidos e condições especiais.",
    hint: "A IA poderá oferecer condições especiais aos clientes interessados.",
    placeholders: {
      name: "Ex: Desconto de Primeira Compra",
      price: "Ex: 10% de desconto imediato",
      details: "Ex: Válido para compras superiores a 30€ com cupom BEMVINDO"
    }
  },
  {
    kind: "devolucoes",
    title: "Trocas, Devoluções e Garantia",
    icon: "devolucoes",
    category: "Pós-Venda",
    description: "Prazos para trocas, regras de embalagem original, reembolso e garantia.",
    hint: "Regras claras de troca trazem segurança aos clientes e evitam reclamações.",
    placeholders: {
      name: "Ex: Prazo de Troca de Artigos",
      price: "Ex: 30 dias após a compra",
      details: "Ex: Apresentação de recibo/fatura, produto sem marcas de uso e na embalagem original"
    }
  },
  {
    kind: "entregas",
    title: "Envios, Prazos de Entrega e Fretes",
    icon: "entregas",
    category: "Logística",
    description: "Regiões atendidas, valor de frete/portes, prazos médios de entrega e transportadora.",
    hint: "A IA responderá na hora o valor e prazo de envio quando o cliente perguntar.",
    placeholders: {
      name: "Ex: Envio Padrão Nacional",
      price: "Ex: 4.50€ (Grátis acima de 50€)",
      details: "Ex: Entrega em 24h a 48h úteis via CTT Expresso em Portugal Continental"
    }
  },
  {
    kind: "faq",
    title: "Perguntas Frequentes (FAQ)",
    icon: "faq",
    category: "Dúvidas Frequentes",
    description: "Perguntas mais repetidas pelos clientes acompanhadas das respostas oficiais.",
    hint: "Organize orientações para responder às dúvidas mais comuns.",
    placeholders: {
      name: "Ex: Os produtos têm garantia?",
      price: "Ex: Sim, garantia oficial de 3 anos",
      details: "Ex: Cobre defeitos de fabricação com assistência técnica autorizada"
    }
  },
  {
    kind: "localizacao",
    title: "Localização e Morada",
    icon: "localizacao",
    category: "Endereço & Acesso",
    description: "Morada da loja/escritório, pontos de referência, transporte e estacionamento.",
    hint: "Facilite para o cliente encontrar o seu estabelecimento físico.",
    placeholders: {
      name: "Ex: Morada Principal da Loja",
      price: "Ex: Rua Central nº 120, Lisboa",
      details: "Ex: Em frente ao metro, contamos com estacionamento gratuito para clientes"
    }
  },
  {
    kind: "contactos",
    title: "Canais Oficiais de Contacto",
    icon: "contactos",
    category: "Canais Diretos",
    description: "Telefone comercial, e-mails específicos e horários de suporte.",
    hint: "Permite que a IA informe o contacto humano quando necessário.",
    placeholders: {
      name: "Ex: Linha Telefónica de Apoio",
      price: "Ex: +351 912 345 678",
      details: "Ex: Atendimento de apoio técnico de Segunda a Sexta das 10h às 18h"
    }
  },
  {
    kind: "regras_atendimento",
    title: "Regras de Suporte e Atendimento",
    icon: "regras_atendimento",
    category: "Diretrizes",
    description: "Instruções de tom de voz, tratamento de reclamações e encaminhamento a supervisores.",
    hint: "Oriente o agente como lidar com situações delicadas ou exigências especiais.",
    placeholders: {
      name: "Ex: Protocolo em Reclamações",
      price: "Ex: Atendimento Prioritário",
      details: "Ex: Manter tom empático, pedir desculpas pelo transtorno e escalar ao gerente"
    }
  }
];

function escapeHtml(str) {
  if (!str) return "";
  return String(str)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#039;");
}

function authHeaders(json = true) {
  return {
    ...(token ? { Authorization: `Bearer ${token}` } : {}),
    ...(json ? { "Content-Type": "application/json" } : {})
  };
}

// Cache inteligente e deduplicação de requisições em voo
const apiCache = new Map();
const inFlightRequests = new Map();
const CACHE_TTL = 30000; // 30 segundos

async function api(url, options = {}) {
  const method = (options.method || "GET").toUpperCase();
  const useGetCache = method === "GET" && options.cache !== "no-store";

  if (useGetCache) {
    const cached = apiCache.get(url);
    if (cached && Date.now() - cached.ts < CACHE_TTL) {
      return cached.data;
    }
    if (inFlightRequests.has(url)) {
      return inFlightRequests.get(url);
    }
  }

  const runRequest = async () => {
    let controller = null;
    let signal = options.signal;
    if (!signal && typeof AbortController !== "undefined") {
      controller = new AbortController();
      signal = controller.signal;
      const timeoutMs = Number(options.timeoutMs) || 45000;
      setTimeout(() => controller.abort(), timeoutMs);
    }

    try {
      const res = await trackControlRequest(fetch(url, {
        ...options,
        signal,
        headers: { ...authHeaders(options.body !== undefined), ...(options.headers || {}) }
      }));
      let data = {};
      try { data = await res.json(); } catch {}
      if (!res.ok) {
        if (res.status === 401 && token) { expireAuthSession(); }
        if (res.status === 402) {
          hasActiveSub = false;
          applyPaywallState(false);
          openPaywallModal();
          const error = new Error(getGenericErrorMessage());
          error.status = 402;
          throw error;
        }
        const isTokenExpired = Boolean(
          data.detail?.code === "token_expired" ||
          data.detail?.needs_reconnect ||
          data.needs_reconnect
        );
        const errMsg = isTokenExpired ? getEmailReconnectMessage() : getGenericErrorMessage();
        const error = new Error(errMsg);
        error.status = res.status;
        error.isTokenExpired = isTokenExpired;
        error.retryAfter = Number(data.detail?.retry_after || res.headers.get("Retry-After") || 0);
        throw error;
      }

      if (method === "GET") {
        if (useGetCache) apiCache.set(url, { data, ts: Date.now() });
      } else {
        // Invalidação seletiva de rotas afetadas
        const base = url.split("?")[0];
        if (base === "/api/business-info" || base.startsWith("/api/business-info/")) {
          businessInfoRevision++;
        }
        for (const key of apiCache.keys()) {
          if (key === base || key.startsWith(base) || (base.startsWith("/api/business-info") && key.startsWith("/api/business-info")) || (base.startsWith("/api/contacts") && key.startsWith("/api/contacts"))) {
            apiCache.delete(key);
          }
        }
      }
      return data;
    } catch (e) {
      if (useGetCache) {
        const cached = apiCache.get(url);
        if (cached) return cached.data;
      }
      if (e.name === "AbortError" || e instanceof TypeError) {
        throw new Error(getGenericErrorMessage());
      }
      throw e;
    } finally {
      if (useGetCache) {
        inFlightRequests.delete(url);
      }
    }
  };

  if (method === "GET") {
    const promise = runRequest();
    if (useGetCache) inFlightRequests.set(url, promise);
    return promise;
  }
  return runRequest();
}

function showNotice(msg, error = false) {
  const n = $("#notice");
  if (!n) return;
  const isTokenExp = (msg && typeof msg === "object" && msg.isTokenExpired) ||
                     (typeof msg === "string" && (
                       msg.includes("O agente foi pausado") ||
                       msg.includes("The agent was paused") ||
                       msg.includes("reconecte o e-mail") ||
                       msg.includes("reconnect your email")
                     ));
  if (isTokenExp) {
    n.textContent = getEmailReconnectMessage();
    n.classList.remove("hidden");
    n.classList.add("error-notice");
    window.scrollTo({ top: 0, behavior: "smooth" });
    setTimeout(() => n.classList.add("hidden"), 8000);
    return;
  }
  const isErr = error || (msg instanceof Error) || (typeof msg === "string" && /^(erro|error|falha|failed|exception)\b/i.test(msg.trim()));
  if (isErr) {
    n.textContent = getGenericErrorMessage();
    n.classList.remove("hidden");
    n.classList.add("error-notice");
  } else {
    const translated = window.t ? window.t(msg) : msg;
    n.textContent = translated;
    n.classList.remove("hidden", "error-notice");
  }
  window.scrollTo({ top: 0, behavior: "smooth" });
  setTimeout(() => n.classList.add("hidden"), 5000);
}

window.addEventListener("drexier:languagechange", () => {
  const n = $("#notice");
  if (n && n.classList.contains("error-notice") && !n.classList.contains("hidden")) {
    if (isTokenNeedsReconnect) {
      n.textContent = getEmailReconnectMessage();
    } else {
      n.textContent = getGenericErrorMessage();
    }
  }
  const authErr = $("#auth-error");
  if (authErr && authErr.textContent) {
    authErr.textContent = getGenericErrorMessage();
  }
  if (isTokenNeedsReconnect) {
    const reconnectTitle = $("#email-reconnect-alert-title");
    if (reconnectTitle) reconnectTitle.textContent = getEmailReconnectMessage();
    const liveStatusText = $("#live-status-text");
    if (liveStatusText) liveStatusText.textContent = getEmailReconnectMessage();
    updateDashboardFrozenBanner(true);
  }
});

/* Modal Expansível Global com Fundo Desfocado */
let modalReturnFocus = null;

function openModal(htmlContent) {
  const modal = $("#card-expand-modal");
  const shell = $("#expanded-card-content");
  modalReturnFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  // SEC C5: Sanitização de conteúdo HTML de modal com DOMPurify contra XSS
  shell.innerHTML = typeof DOMPurify !== "undefined" ? DOMPurify.sanitize(htmlContent) : htmlContent;
  const heading = shell.querySelector(".expanded-header-title");
  if (heading) {
    heading.id = "expanded-modal-title";
    modal.setAttribute("aria-labelledby", heading.id);
  }
  modal.classList.remove("hidden");
  document.body.style.overflow = "hidden";
  requestAnimationFrame(() => {
    shell.querySelector("#modal-close-btn")?.focus();
  });
}

function closeModal() {
  const modal = $("#card-expand-modal");
  modal.classList.add("hidden");
  document.body.style.overflow = "";
  currentExpandedCardId = null;
  currentEditingItemIndex = null;
  if (modalReturnFocus?.isConnected) modalReturnFocus.focus();
  modalReturnFocus = null;
}

async function requestModalClose() {
  if (currentExpandedCardId !== null) {
    const saved = await saveCardGeneralData(currentExpandedCardId);
    if (!saved) return;
  }
  closeModal();
}

$("#card-expand-modal").addEventListener("click", e => {
  if (e.target === $("#card-expand-modal")) requestModalClose();
});

window.addEventListener("keydown", e => {
  const modal = $("#card-expand-modal");
  if (modal.classList.contains("hidden")) return;
  if (e.key === "Escape") {
    requestModalClose();
    return;
  }
  if (e.key === "Tab") {
    const focusable = $$("#expanded-card-content button:not(:disabled), #expanded-card-content input:not(:disabled), #expanded-card-content textarea:not(:disabled), #expanded-card-content select:not(:disabled), #expanded-card-content [tabindex]:not([tabindex='-1'])");
    if (!focusable.length) {
      e.preventDefault();
      modal.focus();
      return;
    }
    const first = focusable[0];
    const last = focusable[focusable.length - 1];
    if (e.shiftKey && document.activeElement === first) {
      e.preventDefault();
      last.focus();
    } else if (!e.shiftKey && document.activeElement === last) {
      e.preventDefault();
      first.focus();
    }
  }
});

/* Autenticação */
let authChallengeId = null;
let authChallengeReturnTab = "login";

function showAuthCodeChallenge(response, returnTab) {
  authChallengeId = response.challenge_id;
  authChallengeReturnTab = returnTab;
  resetToken = null;
  clearTimeout(authChallengeTimer);
  clearInterval(authLockoutTimer);
  $("#auth-tabs")?.classList.add("hidden");
  $("#login-form").classList.add("hidden");
  $("#signup-form").classList.add("hidden");
  $("#password-reset-form").classList.add("hidden");
  $("#auth-code-form").classList.remove("hidden");
  $("#auth-code-message").textContent = `Introduza o código de 6 dígitos enviado para ${response.email}.`;
  $("#auth-code").value = "";
  $("#auth-code").disabled = false;
  $("#auth-code-form button[type='submit']").disabled = false;
  $("#auth-code-back").disabled = false;
  $("#auth-notice").classList.add("hidden");
  $("#auth-error").textContent = "";
  $("#auth-code").focus();
  authChallengeTimer = setTimeout(() => {
    authChallengeId = null;
    if (returnTab === "password_reset") {
      setAuthTab("login");
    } else {
      setAuthTab(returnTab);
    }
    $("#auth-error").textContent = getGenericErrorMessage();
  }, Math.max(1, Number(response.expires_in || 600)) * 1000);
}

function setAuthTab(tab) {
  authChallengeId = null;
  clearTimeout(authChallengeTimer);
  clearInterval(authLockoutTimer);
  resetToken = null;
  $("#auth-tabs")?.classList.remove("hidden");
  $$("[data-auth]").forEach(b => b.classList.toggle("active", b.dataset.auth === tab));
  $("#login-form").classList.toggle("hidden", tab !== "login");
  $("#signup-form").classList.toggle("hidden", tab !== "signup");
  $("#password-reset-form").classList.add("hidden");
  $("#auth-code-form").classList.add("hidden");
  $("#auth-error").textContent = "";
  $("#auth-notice").classList.add("hidden");
}

function showAuthNotice(message) {
  const notice = $("#auth-notice");
  notice.textContent = message;
  notice.classList.remove("hidden");
}

function startAuthLockoutCountdown(retryAfter) {
  const retryAt = Date.now() + retryAfter * 1000;
  clearTimeout(authChallengeTimer);
  const input = $("#auth-code");
  const submitButton = $("#auth-code-form button[type='submit']");
  const backButton = $("#auth-code-back");
  input.disabled = true;
  submitButton.disabled = true;
  backButton.disabled = true;
  clearInterval(authLockoutTimer);
  authLockoutTimer = setInterval(() => {
    const remaining = Math.max(0, Math.ceil((retryAt - Date.now()) / 1000));
    if (remaining === 0) {
      clearInterval(authLockoutTimer);
      input.disabled = false;
      submitButton.disabled = false;
      backButton.disabled = false;
      authChallengeId = null;
      if (authChallengeReturnTab === "password_reset") {
        setAuthTab("login");
      } else {
        setAuthTab(authChallengeReturnTab);
      }
      $("#auth-error").textContent = "";
      return;
    }
    $("#auth-error").textContent = getGenericErrorMessage();
  }, 1000);
}
$$("[data-auth]").forEach(b => b.addEventListener("click", () => setAuthTab(b.dataset.auth)));
$("#forgot-password")?.addEventListener("click", async e => {
  const email = $("#login-form input[name='email']").value;
  const emailInput = $("#login-form input[name='email']");
  if (!emailInput.checkValidity()) {
    emailInput.reportValidity();
    return;
  }
  $("#auth-error").textContent = "";
  $("#auth-notice").classList.add("hidden");
  const submitButton = e.currentTarget;
  const originalLabel = submitButton.textContent;
  submitButton.disabled = true;
  submitButton.textContent = "A enviar código...";
  try {
    const response = await api("/api/auth/password-reset", {
      method: "POST",
      body: JSON.stringify({ email }),
    });
    if (response.challenge_required) {
      showAuthCodeChallenge(response, "password_reset");
    } else {
      showAuthNotice(response.message);
    }
  } catch (error) {
    $("#auth-error").textContent = getGenericErrorMessage();
  } finally {
    submitButton.disabled = false;
    submitButton.textContent = originalLabel;
  }
});

$("#password-reset-form")?.addEventListener("submit", async e => {
  e.preventDefault();
  $("#auth-error").textContent = "";
  const data = Object.fromEntries(new FormData(e.currentTarget));
  if (data.password !== data.confirm_password) {
    $("#auth-error").textContent = getGenericErrorMessage();
    return;
  }
  const submitButton = e.currentTarget.querySelector("button[type='submit']");
  const originalLabel = submitButton.textContent;
  submitButton.disabled = true;
  submitButton.textContent = "A alterar senha...";
  try {
    const response = await api("/api/auth/password-reset/complete", {
      method: "POST",
      body: JSON.stringify({ ...data, reset_token: resetToken }),
    });
    resetToken = null;
    clearTimeout(authChallengeTimer);
    setAuthTab("login");
    showAuthNotice(response.message);
  } catch (error) {
    $("#auth-error").textContent = getGenericErrorMessage();
    if (error.status === 401) {
      resetToken = null;
      setAuthTab("login");
    }
  } finally {
    submitButton.disabled = false;
    submitButton.textContent = originalLabel;
  }
});

$("#login-form").addEventListener("submit", async e => {
  e.preventDefault();
  $("#auth-error").textContent = "";
  const d = Object.fromEntries(new FormData(e.target));
  const submitButton = e.currentTarget.querySelector('button[type="submit"]');
  const originalLabel = submitButton.textContent;
  submitButton.disabled = true;
  submitButton.textContent = "A enviar código...";
  try {
    const r = await api("/api/auth/login", { method: "POST", body: JSON.stringify(d) });
    if (r.challenge_required) {
      showAuthCodeChallenge(r, "login");
      return;
    }
    saveAuthToken(r.token);
    await boot();
  } catch (err) {
    $("#auth-error").textContent = getGenericErrorMessage();
  } finally {
    submitButton.disabled = false;
    submitButton.textContent = originalLabel;
  }
});

$("#signup-form").addEventListener("submit", async e => {
  e.preventDefault();
  $("#auth-error").textContent = "";
  const d = Object.fromEntries(new FormData(e.target));
  if (d.password !== d.confirm_password) {
    $("#auth-error").textContent = getGenericErrorMessage();
    return;
  }
  const submitButton = e.currentTarget.querySelector('button[type="submit"]');
  const originalLabel = submitButton.textContent;
  submitButton.disabled = true;
  submitButton.textContent = "A enviar código...";
  try {
    const r = await api("/api/auth/signup", { method: "POST", body: JSON.stringify(d) });
    if (r.challenge_required) {
      showAuthCodeChallenge(r, "signup");
      return;
    }
    saveAuthToken(r.token);
    await boot();
  } catch (err) {
    $("#auth-error").textContent = getGenericErrorMessage();
    if (err.retryAfter > 0) {
      startAuthLockoutCountdown(err.retryAfter);
    }
  } finally {
    submitButton.disabled = false;
    submitButton.textContent = originalLabel;
  }
});

$("#auth-code-form")?.addEventListener("submit", async e => {
  e.preventDefault();
  $("#auth-error").textContent = "";
  const submitButton = e.currentTarget.querySelector('button[type="submit"]');
  const originalLabel = submitButton.textContent;
  submitButton.disabled = true;
  submitButton.textContent = "A confirmar...";
  try {
    const r = await api("/api/auth/verify", {
      method: "POST",
      body: JSON.stringify({ challenge_id: authChallengeId, code: $("#auth-code").value }),
    });
    clearTimeout(authChallengeTimer);
    if (r.password_reset_required) {
      resetToken = r.reset_token;
      $("#auth-code-form").classList.add("hidden");
      $("#password-reset-form").classList.remove("hidden");
      $("#auth-error").textContent = "";
      $("#password-reset-form input[name='password']").focus();
      authChallengeTimer = setTimeout(() => {
        resetToken = null;
        setAuthTab("login");
        $("#auth-error").textContent = getGenericErrorMessage();
      }, 10 * 60 * 1000);
      return;
    }
    saveAuthToken(r.token);
    authChallengeId = null;
    await boot();
  } catch (err) {
    $("#auth-error").textContent = getGenericErrorMessage();
    if (err.retryAfter > 0) {
      startAuthLockoutCountdown(err.retryAfter);
    }
  } finally {
    submitButton.disabled = false;
    submitButton.textContent = originalLabel;
  }
});

$("#auth-code-back")?.addEventListener("click", () => {
  authChallengeId = null;
  setAuthTab(authChallengeReturnTab);
});

function showLanding() {
  document.documentElement.classList.remove("is-authenticated");
  $("#landing")?.classList.remove("hidden");
  $("#auth")?.classList.add("hidden");
  $("#app")?.classList.add("hidden");
}

function showAuth(mode = "login") {
  authChallengeId = null;
  authChallengeReturnTab = mode;
  clearTimeout(authChallengeTimer);
  clearInterval(authLockoutTimer);
  document.documentElement.classList.remove("is-authenticated");
  $("#landing")?.classList.add("hidden");
  $("#auth")?.classList.remove("hidden");
  $("#app")?.classList.add("hidden");
  $$("#auth .tab").forEach(t => t.classList.toggle("active", t.dataset.auth === mode));
  $("#auth-tabs")?.classList.remove("hidden");
  $("#login-form")?.classList.toggle("hidden", mode !== "login");
  $("#signup-form")?.classList.toggle("hidden", mode !== "signup");
  $("#auth-code-form")?.classList.add("hidden");
  $("#password-reset-form")?.classList.add("hidden");
  $("#auth-notice")?.classList.add("hidden");
  const errEl = $("#auth-error");
  if (errEl) errEl.textContent = "";
}

function openApp() {
  document.documentElement.classList.add("is-authenticated");
  $("#landing")?.classList.add("hidden");
  $("#auth")?.classList.add("hidden");
  $("#app")?.classList.remove("hidden");
}

async function boot() {
  openApp(); // Abre a interface da conta de forma instantânea sem piscar landing
  try {
    me = await api("/api/me");
    if (me && me.refreshed_token) {
      token = me.refreshed_token;
      localStorage.setItem("drexier_token", token);
    }
    startLivePolling();
    $("#side-user").textContent = me.name;
    fillSettings();
    loadAutomationLevel();
    loadEmailStatus();
    setupAutomationLevelListeners();

    // Limpeza de chaves residuais de legado se presentes
    localStorage.removeItem("drexier_wa_pending_code");
    localStorage.removeItem("drexier_wa_redirect_uri");
    localStorage.removeItem("drexier_wa_oauth_error");

    // Deteta se o utilizador acabou de autorizar na Google via OAuth ou pagou na Stripe
    const urlParams = new URLSearchParams(window.location.search);
    if (urlParams.get("billing") === "success") {
      const sessionId = urlParams.get("session_id");
      let paymentConfirmed = false;
      window.history.replaceState({}, document.title, window.location.pathname);

      if (sessionId) {
        try {
          const verified = await api(`/api/billing/verify-session?session_id=${encodeURIComponent(sessionId)}`);
          paymentConfirmed = !!verified?.has_active_subscription;
          if (paymentConfirmed) {
            hasActiveSub = true;
            applyPaywallState(true);
          } else {
            showNotice(
              "A Stripe ainda não confirmou a ativação. Atualize o estado na aba Faturação antes de tentar pagar novamente.",
              true
            );
          }
        } catch (e) {
          console.error("Falha ao confirmar o pagamento na Stripe:", e);
          showNotice(
            `O pagamento ainda não foi confirmado pela aplicação: ${e.message} Abra Faturação e atualize o estado antes de tentar pagar novamente.`,
            true
          );
        }
      } else {
        showNotice(
          "Não recebemos o identificador da sessão de pagamento. Abra Faturação e atualize o estado com a Stripe.",
          true
        );
      }

      await navigate("settings");
      $$("[data-setting]").forEach(x => x.classList.toggle("active", x.dataset.setting === "billing"));
      $$(".setting-panel").forEach(x => x.classList.toggle("hidden", x.id !== "setting-billing"));
      await loadBillingStatus();
      if (paymentConfirmed) {
        showNotice("Pagamento confirmado pela Stripe. O seu Plano Business está ativo.");
      }
      return;
    } else if (urlParams.get("billing") === "cancel") {
      showNotice("O processo de subscrição foi interrompido. Pode aderir ao Plano Business a qualquer momento na aba Faturação.");
      window.history.replaceState({}, document.title, window.location.pathname);
      await navigate("settings");
      $$("[data-setting]").forEach(x => x.classList.toggle("active", x.dataset.setting === "billing"));
      $$(".setting-panel").forEach(x => x.classList.toggle("hidden", x.id !== "setting-billing"));
      await loadBillingStatus();
      return;
    } else if (urlParams.get("email_auth") === "success") {
      showNotice("Conta de e-mail oficial (Google Gmail) conectada com sucesso! A IA já está pronta para responder aos clientes.");
      window.history.replaceState({}, document.title, window.location.pathname);
      await navigate("settings");
      $$("[data-setting]").forEach(x => x.classList.toggle("active", x.dataset.setting === "integration"));
      $$(".setting-panel").forEach(x => x.classList.toggle("hidden", x.id !== "setting-integration"));
      await loadEmailStatus();
      return;
    } else if (urlParams.get("email_auth") === "error") {
      const reason = urlParams.get("reason") || "Erro na autorização do fornecedor de e-mail.";
      showNotice(getGenericErrorMessage(), true);
      window.history.replaceState({}, document.title, window.location.pathname);
      await navigate("settings");
      return;
    }

    // Restaura a aba exata onde o utilizador estava
    const savedPage = localStorage.getItem("drexier_active_page") || "dashboard";
    await navigate(savedPage);
  } catch (err) {
    if (err.status === 401) {
      token = "";
      localStorage.removeItem("drexier_token");
      localStorage.removeItem("drexier_active_page");
      document.documentElement.classList.remove("is-authenticated");
      showAuth("login");
      const errEl = $("#auth-error");
      if (errEl) errEl.textContent = getGenericErrorMessage();
    } else {
      // Falha temporária de rede / recarregamento: mantém o utilizador autenticado dentro do software
      console.warn("Aviso na inicialização do perfil:", err);
      const savedPage = localStorage.getItem("drexier_active_page") || "dashboard";
      await navigate(savedPage);
    }
  }
}

function logoutNow() {
  stopLivePolling();
  token = "";
  me = null;
  localStorage.removeItem("drexier_token");
  localStorage.removeItem("drexier_active_page");
  document.documentElement.classList.remove("is-authenticated");
  $("#app").classList.add("hidden");
  $("#confirm-modal").classList.add("hidden");
  closeModal();
  showLanding();
}

$("#logout").addEventListener("click", () => $("#confirm-modal").classList.remove("hidden"));
$("#logout-account").addEventListener("click", () => $("#confirm-modal").classList.remove("hidden"));
$("#cancel-logout").addEventListener("click", () => $("#confirm-modal").classList.add("hidden"));
$("#confirm-logout").addEventListener("click", logoutNow);
$("#mobile-menu").addEventListener("click", () => $(".sidebar").classList.toggle("open"));
$$("[data-page]").forEach(b => b.addEventListener("click", (e) => {
  e.preventDefault();
  navigate(b.dataset.page);
}));
$$("[data-goto]").forEach(b => b.addEventListener("click", (e) => {
  e.preventDefault();
  navigate(b.dataset.goto);
}));

const pageMeta = {
  dashboard: ["Dashboard", "Visão geral do atendimento"],
  messages: ["Mensagens", "Interações com clientes"],
  reports: ["Relatórios", "Aquisição e desempenho das respostas"],
  business: ["Negócio", "Base de conhecimento do agente"],
  settings: ["Configurações", "Personalize a sua conta e o agente"]
};

window.addEventListener("drexier:languagechange", () => {
  const meta = pageMeta[activePage] || ["", ""];
  const tr = window.t || ((x) => x);
  if ($("#page-title")) $("#page-title").textContent = tr(meta[0]);
  if ($("#page-subtitle")) $("#page-subtitle").textContent = tr(meta[1]);
  if (contactsCache && contactsCache.length) {
    renderContactsList(contactsCache);
  }
  if (selectedContact && conversationMessagesCache[selectedContact]) {
    const conv = $("#conversation");
    if (conv) buildConversationDOM(conv, conversationMessagesCache[selectedContact], selectedContact, false);
  } else if ($("#conversation")) {
    resetConversationCanvas();
  }
  if (dashboardCacheData) {
    renderDashboardData(dashboardCacheData);
  }
});

let currentNavSeq = 0;

async function navigate(page) {
  const seq = ++currentNavSeq;
  activePage = page;
  localStorage.setItem("drexier_active_page", page);
  $$("[data-page]").forEach(b => b.classList.toggle("active", b.dataset.page === page));
  $$(".page").forEach(s => s.classList.toggle("hidden", s.id !== `page-${page}`));
  const meta = pageMeta[page] || ["", ""];
  const t = window.t || ((x) => x);
  $("#page-title").textContent = t(meta[0]);
  $("#page-subtitle").textContent = t(meta[1]);
  $(".sidebar").classList.remove("open");

  // Renderização instantânea imediata a partir de caches em memória
  try {
    if (page === "dashboard") {
      if (dashboardCacheData) renderDashboardData(dashboardCacheData);
      Promise.allSettled([loadDashboard(), loadBillingStatus()]).catch(() => {});
    } else if (page === "messages") {
      if (!selectedContact && window.innerWidth <= 860) {
        $("#messages-canvas-col")?.classList.remove("active");
        $("#messages-inbox-col")?.classList.remove("hidden");
      }
      if (contactsCache && contactsCache.length) {
        renderContactsList(contactsCache);
      } else {
        const list = $("#contacts-list");
        if (list) {
          list.innerHTML = '<div class="empty" style="padding:24px; color:var(--text-tertiary);"><span class="pulse-indicator" style="display:inline-block; margin-right:8px;"></span>A carregar conversas...</div>';
        }
      }
      loadContacts().catch(() => {});
    } else if (page === "reports") {
      loadReports().catch((e) => showNotice(e.message, true));
    } else if (page === "business") {
      if (infoCache && infoCache.length) renderCardsFromCache();
      loadInfo().catch((e) => showNotice(e.message, true));
    } else if (page === "settings") {
      fillSettings();
      Promise.allSettled([loadMe(), loadEmailStatus(), loadBillingStatus()]).catch(() => {});
    }
  } catch (e) {
    showNotice(e.message, true);
  }
}


/* ============================================================
   FLOATING ARCADE CHART TOOLTIPS (HOVER ETAPAS)
   ============================================================ */
let globalChartTooltip = null;
function getChartTooltip() {
  if (!globalChartTooltip) {
    globalChartTooltip = document.createElement("div");
    globalChartTooltip.className = "arcade-chart-tooltip";
    document.body.appendChild(globalChartTooltip);
  }
  return globalChartTooltip;
}

function showChartTooltip(e, text, badge) {
  const tip = getChartTooltip();
  tip.innerHTML = `${escapeHtml(text)}${badge ? `<span class="arcade-chart-tooltip-badge">${escapeHtml(badge)}</span>` : ""}`;
  tip.style.left = `${e.clientX}px`;
  tip.style.top = `${e.clientY - 12}px`;
  tip.classList.add("visible");
}

function hideChartTooltip() {
  const tip = getChartTooltip();
  tip.classList.remove("visible");
}

/* ============================================================
   DYNAMIC AGENT TOPBAR STATUS HELPER
   ============================================================ */
let currentAgentState = "ready";
let isEmailConnected = false;

function setAgentStatus(state) {
  currentAgentState = state;
  const topbar = $("#topbar-agent-status");
  const side = $("#side-agent-status");
  const cssClass = state === "ready" ? "active" : (state === "paused" ? "inactive" : state);

  if (topbar) {
    topbar.className = `topbar-agent-pill ${cssClass}`;
    const txt = topbar.querySelector("span:last-child");
    if (txt) {
      if (state === "ready") txt.textContent = "IA Ativa";
      else if (state === "responding") txt.textContent = "A responder...";
      else if (state === "paused") txt.textContent = "Agente Desativado";
      else if (state === "disconnected") txt.textContent = "Desconectado";
    }
  }

  if (side) {
    side.className = `sidebar-agent-status ${cssClass}`;
    const txt = side.querySelector("span:last-child");
    if (txt) {
      if (state === "ready") txt.textContent = "Agente Ativo";
      else if (state === "responding") txt.textContent = "A responder...";
      else if (state === "paused") txt.textContent = "Agente Desativado";
      else if (state === "disconnected") txt.textContent = "Desconectado";
    }
  }
}

function syncGlobalAgentState() {
  const hasChannel = Boolean(isEmailConnected);
  const isEnabled = typeof currentAutomationLevel !== "undefined" && currentAutomationLevel !== "disabled";

  const agentSwitchBtn = $("#btn-toggle-agent-global");
  if (agentSwitchBtn) {
    agentSwitchBtn.disabled = false;
    agentSwitchBtn.classList.toggle("active", isEnabled);
    agentSwitchBtn.setAttribute("aria-checked", isEnabled ? "true" : "false");
    agentSwitchBtn.setAttribute(
      "aria-label",
      isEnabled ? "Desativar respostas automáticas do agente" : "Ativar respostas automáticas do agente"
    );
  }

  if (isTokenNeedsReconnect) {
    setAgentStatus("paused");
    return;
  }

  if (!hasChannel) {
    setAgentStatus("disconnected");
  } else if (isEnabled) {
    setAgentStatus("ready");
  } else {
    setAgentStatus("paused");
  }
}

/* Gráfico de Barras */
function renderBars(target, values) {
  const el = $(target);
  if (!el) return;
  el.innerHTML = "";
  el.setAttribute("role", "img");
  el.setAttribute("aria-label", "Comparação de novos clientes no período selecionado");
  const max = Math.max(1, ...values.map(x => Number(x.count) || 0));
  values.forEach(v => {
    const count = Number(v.count) || 0;
    const column = document.createElement("div");
    column.className = "bar-col";
    column.style.cursor = "pointer";

    // Tooltip interativo ao passar o mouse sobre a barra
    column.addEventListener("mouseenter", e => {
      showChartTooltip(e, `Etapa: ${v.date}`, `${count} ${count === 1 ? 'cliente' : 'clientes'}`);
    });
    column.addEventListener("mousemove", e => {
      const tip = getChartTooltip();
      tip.style.left = `${e.clientX}px`;
      tip.style.top = `${e.clientY - 12}px`;
    });
    column.addEventListener("mouseleave", hideChartTooltip);

    const val = document.createElement("span");
    val.className = "bar-val";
    val.textContent = String(count);
    const track = document.createElement("div");
    track.className = "bar-fill-track";
    const fill = document.createElement("div");
    fill.className = "bar-fill";
    fill.style.height = `${count === 0 ? 3 : Math.max(8, (count / max) * 138)}px`;
    track.append(fill);
    const label = document.createElement("span");
    label.className = "bar-label";
    label.textContent = /^\d{4}-\d{2}-\d{2}$/.test(v.date)
      ? v.date.slice(5)
      : v.date;
    column.append(val, track, label);
    el.append(column);
  });
}

/* Dashboard com Cards Expansíveis */
async function remindImportantClient(item, triggerBtn) {
  if (!item || !item.id) return;
  const tr = window.t || ((s) => s);
  const origText = triggerBtn ? triggerBtn.textContent : "";
  if (triggerBtn) {
    triggerBtn.disabled = true;
    triggerBtn.textContent = tr("A enviar...");
  }
  try {
    await api(`/api/conversions/${Number(item.id)}/remind`, { method: "POST" });
    showNotice(tr(`Lembrete com IA enviado para ${item.name || item.contact_key || tr("o cliente")}.`));
  } catch (err) {
    showNotice(err.message || tr("Não foi possível enviar o lembrete."), true);
  } finally {
    if (triggerBtn) {
      triggerBtn.disabled = false;
      triggerBtn.textContent = origText;
    }
  }
}

async function confirmSemiImportantClient(item, triggerBtn, closeAfter = false) {
  if (!item || !item.id) return;
  const tr = window.t || ((s) => s);
  const origText = triggerBtn ? triggerBtn.textContent : "";
  if (triggerBtn) {
    triggerBtn.disabled = true;
    triggerBtn.textContent = tr("A confirmar...");
  }
  try {
    await api(`/api/conversions/${Number(item.id)}/confirm-semi`, { method: "POST" });
    if (closeAfter) closeModal();
    await loadDashboard();
    const expandedList = $("#important-expanded-list");
    if (expandedList) {
      const latest = Array.isArray(dashboardCacheData?.important_items) ? dashboardCacheData.important_items : [];
      const searchVal = $("#important-search-input")?.value || "";
      renderImportantExpandedList(latest, searchVal);
    }
    showNotice(tr("Pedido confirmado e cliente notificado com sucesso."));
  } catch (err) {
    showNotice(err.message || tr("Não foi possível confirmar o pedido."), true);
    if (triggerBtn) {
      triggerBtn.disabled = false;
      triggerBtn.textContent = origText;
    }
  }
}

async function deleteImportantClient(item, triggerBtn, closeAfter = false) {
  if (!item || !item.id) return;
  const tr = window.t || ((s) => s);
  if (!confirm(`Apagar ${item.name || item.contact_key || "este cliente"} da lista?`)) return;
  if (triggerBtn) triggerBtn.disabled = true;
  try {
    await api(`/api/conversions/${Number(item.id)}/important`, { method: "DELETE" });
    if (closeAfter) closeModal();
    await loadDashboard();
    const expandedList = $("#important-expanded-list");
    if (expandedList) {
      const latest = Array.isArray(dashboardCacheData?.important_items) ? dashboardCacheData.important_items : [];
      const searchVal = $("#important-search-input")?.value || "";
      renderImportantExpandedList(latest, searchVal);
    }
    showNotice(tr("Registo apagado com sucesso."));
  } catch (err) {
    showNotice(err.message || tr("Não foi possível apagar o registo."), true);
    if (triggerBtn) triggerBtn.disabled = false;
  }
}

function createImportantClientElement(item) {
  const tr = window.t || ((s) => s);
  const rect = document.createElement("div");
  rect.className = "important-client-rect";
  rect.setAttribute("role", "button");
  rect.setAttribute("tabindex", "0");

  const reqType = String(item.request_type || "").toLowerCase();
  const isPurchase = reqType === "purchase" || reqType === "compra";
  const typeLabel = isPurchase ? tr("Compra") : tr("Agendamento");
  const isSemiPending =
    (dashboardCacheData?.automation_level || "semi") === "semi" &&
    (item.status === "pending" || item.status === "validating");

  const info = document.createElement("div");
  info.className = "important-client-info";
  info.innerHTML = `
    <span class="important-client-name">${escapeHtml(item.name || item.contact_key || tr("Cliente"))}</span>
    <span class="important-type-pill ${isPurchase ? "purchase" : ""}">${escapeHtml(typeLabel)}</span>
    ${isSemiPending ? `<span class="important-pending-pill">${escapeHtml(tr("Por confirmar"))}</span>` : ""}
  `;

  const actions = document.createElement("div");
  actions.className = "important-client-actions";

  if (isSemiPending) {
    const confirmBtn = document.createElement("button");
    confirmBtn.type = "button";
    confirmBtn.className = "btn primary xs";
    confirmBtn.textContent = tr("Confirmar");
    confirmBtn.addEventListener("click", e => {
      e.stopPropagation();
      confirmSemiImportantClient(item, confirmBtn, false);
    });

    const rejectBtn = document.createElement("button");
    rejectBtn.type = "button";
    rejectBtn.className = "btn outline xs danger";
    rejectBtn.textContent = tr("Não confirmar");
    rejectBtn.addEventListener("click", e => {
      e.stopPropagation();
      cancelImportantClient(item, rejectBtn, false);
    });
    actions.append(confirmBtn, rejectBtn);
  } else {
    const remindBtn = document.createElement("button");
    remindBtn.type = "button";
    remindBtn.className = "btn outline xs";
    remindBtn.textContent = tr("Lembrar com IA");
    remindBtn.addEventListener("click", e => {
      e.stopPropagation();
      remindImportantClient(item, remindBtn);
    });

    const unbookBtn = document.createElement("button");
    unbookBtn.type = "button";
    unbookBtn.className = "btn outline xs danger";
    unbookBtn.textContent = tr("Desmarcar");
    unbookBtn.addEventListener("click", e => {
      e.stopPropagation();
      cancelImportantClient(item, unbookBtn, false);
    });
    actions.append(remindBtn, unbookBtn);
  }

  const trashBtn = document.createElement("button");
  trashBtn.type = "button";
  trashBtn.className = "btn-important-trash";
  trashBtn.title = tr("Apagar");
  trashBtn.setAttribute("aria-label", tr(`Apagar ${item.name || item.contact_key || tr("Cliente")}`));
  trashBtn.innerHTML = `<svg class="svg-icon" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><polyline points="3 6 5 6 21 6"></polyline><path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a1 1 0 0 1 1-1h4a1 1 0 0 1 1 1v2"></path></svg>`;
  trashBtn.addEventListener("click", e => {
    e.stopPropagation();
    deleteImportantClient(item, trashBtn, false);
  });

  actions.appendChild(trashBtn);
  rect.append(info, actions);

  rect.addEventListener("click", () => openImportantMessageModal(item));
  rect.addEventListener("keydown", e => {
    if (e.key === "Enter" || e.key === " ") {
      e.preventDefault();
      openImportantMessageModal(item);
    }
  });
  return rect;
}

function renderImportantExpandedList(items, filterText = "") {
  const tr = window.t || ((s) => s);
  const container = $("#important-expanded-list");
  if (!container) return;
  const query = String(filterText || "").trim().toLowerCase();
  const filtered = query
    ? items.filter(it => {
        const hay = `${it.name || ""} ${it.contact_key || ""} ${it.message || ""}`.toLowerCase();
        return hay.includes(query);
      })
    : items;

  if (!filtered.length) {
    container.className = "empty";
    container.textContent = query
      ? tr("Nenhum cliente encontrado para esta pesquisa.")
      : tr("Nenhum cliente com intenção detectada.");
    return;
  }

  container.className = "important-list important-list-expanded";
  container.innerHTML = "";
  filtered.forEach(item => {
    container.appendChild(createImportantClientElement(item));
  });
}

function openExpandedImportantModal() {
  const tr = window.t || ((s) => s);
  const items = Array.isArray(dashboardCacheData?.important_items) ? dashboardCacheData.important_items : [];
  openModal(`
    <div class="expanded-header">
      <div class="expanded-header-left">
        <div class="expanded-header-kbadge"><span class="expanded-header-kbadge-dot"></span>${escapeHtml(tr(`IMPORTANTE (${items.length})`))}</div>
        <h2 class="expanded-header-title" id="expanded-modal-title">${escapeHtml(tr("Clientes Importantes"))}</h2>
      </div>
      <button class="expanded-close" id="modal-close-btn">&times;</button>
    </div>
    <div class="expanded-body">
      <input type="search" id="important-search-input" class="important-expanded-search" placeholder="${escapeHtml(tr("Pesquisar cliente por nome, e-mail ou mensagem..."))}" autocomplete="off">
      <div id="important-expanded-list"></div>
    </div>
    <div class="expanded-footer" style="justify-content:flex-end;">
      <button class="btn primary" id="modal-done-btn">${escapeHtml(tr("Fechar"))}</button>
    </div>
  `);
  const shell = $("#expanded-card-content");
  if (shell) shell.classList.add("important-expanded-shell");

  renderImportantExpandedList(items);

  $("#important-search-input")?.addEventListener("input", e => {
    const latest = Array.isArray(dashboardCacheData?.important_items) ? dashboardCacheData.important_items : [];
    renderImportantExpandedList(latest, e.target.value);
  });
  $("#modal-close-btn").onclick = () => {
    shell?.classList.remove("important-expanded-shell");
    closeModal();
  };
  $("#modal-done-btn").onclick = () => {
    shell?.classList.remove("important-expanded-shell");
    closeModal();
  };
}

$("#btn-expand-important")?.addEventListener("click", openExpandedImportantModal);

async function cancelImportantClient(item, triggerBtn, closeAfter = false) {
  if (!item || !item.id) return;
  const tr = window.t || ((s) => s);
  if (!confirm(`Desmarcar o registo de ${item.name || item.contact_key || "este cliente"}?`)) return;
  if (triggerBtn) triggerBtn.disabled = true;
  try {
    await api(`/api/conversions/${Number(item.id)}/cancel`, { method: "POST" });
    if (closeAfter) closeModal();
    await loadDashboard();
    const expandedList = $("#important-expanded-list");
    if (expandedList) {
      const latest = Array.isArray(dashboardCacheData?.important_items) ? dashboardCacheData.important_items : [];
      const searchVal = $("#important-search-input")?.value || "";
      renderImportantExpandedList(latest, searchVal);
    }
    showNotice(tr("Desmarcação efetuada com sucesso."));
  } catch (err) {
    showNotice(err.message || tr("Não foi possível desmarcar."), true);
    if (triggerBtn) triggerBtn.disabled = false;
  }
}

function openImportantMessageModal(item) {
  if (!item) return;
  const tr = window.t || ((s) => s);
  $("#expanded-card-content")?.classList.remove("important-expanded-shell");
  const reqType = String(item.request_type || "").toLowerCase();
  const isPurchase = reqType === "purchase" || reqType === "compra";
  const badgeLabel = isPurchase ? tr("ETAPA FINAL DE COMPRA") : tr("INTENÇÃO DE AGENDAMENTO");
  const clientName = item.name || item.contact_key || tr("Cliente");
  const contactEmail = item.contact_key || "";
  const messageText = item.message || tr("Intenção importante detectada pela IA.");

  const isSemiPending =
    (dashboardCacheData?.automation_level || "semi") === "semi" &&
    (item.status === "pending" || item.status === "validating");

  openModal(`
    <div class="expanded-header">
      <div class="expanded-header-left">
        <div class="expanded-header-kbadge"><span class="expanded-header-kbadge-dot"></span>${escapeHtml(badgeLabel)}${isSemiPending ? ` · ${escapeHtml(tr("POR CONFIRMAR"))}` : ""}</div>
        <h2 class="expanded-header-title" id="expanded-modal-title">${escapeHtml(clientName)}</h2>
      </div>
      <button class="expanded-close" id="modal-close-btn">&times;</button>
    </div>
    <div class="expanded-body">
      ${contactEmail && contactEmail !== clientName ? `<p class="muted" style="margin:0 0 12px; font-size:13px;">${escapeHtml(contactEmail)}</p>` : ""}
      <div class="important-modal-message">${escapeHtml(messageText)}</div>
    </div>
    <div class="expanded-footer" style="justify-content:space-between; flex-wrap:wrap; gap:10px;">
      <div style="display:flex; gap:8px; flex-wrap:wrap; align-items:center;">
        ${
          isSemiPending
            ? `<button class="btn primary small" id="modal-semi-confirm-btn">${escapeHtml(tr("Confirmar"))}</button>
               <button class="btn outline small danger" id="modal-unbook-btn">${escapeHtml(tr("Não confirmar"))}</button>`
            : `<button class="btn outline small" id="modal-remind-ai-btn">${escapeHtml(tr("Lembrar com IA"))}</button>
               <button class="btn outline small danger" id="modal-unbook-btn">${escapeHtml(tr("Desmarcar"))}</button>`
        }
        <button class="btn-important-trash" id="modal-trash-btn" title="${escapeHtml(tr("Apagar"))}" aria-label="${escapeHtml(tr("Apagar"))}">
          <svg class="svg-icon" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><polyline points="3 6 5 6 21 6"></polyline><path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a1 1 0 0 1 1-1h4a1 1 0 0 1 1 1v2"></path></svg>
        </button>
      </div>
      <div style="display:flex; gap:8px; flex-wrap:wrap;">
        <button class="btn outline" id="modal-done-btn">${escapeHtml(tr("Fechar"))}</button>
        <button class="btn primary" id="modal-view-conversation-btn">${escapeHtml(tr("Ver toda a conversa"))}</button>
      </div>
    </div>
  `);
  $("#modal-close-btn").onclick = closeModal;
  $("#modal-done-btn").onclick = closeModal;
  $("#modal-semi-confirm-btn")?.addEventListener("click", e => confirmSemiImportantClient(item, e.currentTarget, true));
  $("#modal-remind-ai-btn")?.addEventListener("click", e => remindImportantClient(item, e.currentTarget));
  $("#modal-unbook-btn").onclick = e => cancelImportantClient(item, e.currentTarget, true);
  $("#modal-trash-btn").onclick = e => deleteImportantClient(item, e.currentTarget, true);
  $("#modal-view-conversation-btn").onclick = () => openImportantConversation(item.contact_id);
}

async function openImportantConversation(contactId) {
  const id = Number(contactId);
  if (!Number.isInteger(id)) return;

  closeModal();
  await navigate("messages");
  if (!contactsCache.some(contact => Number(contact.id) === id)) {
    await loadContacts();
  }
  if (!contactsCache.some(contact => Number(contact.id) === id)) {
    showNotice((window.t || ((s) => s))("Não foi possível encontrar a conversa deste cliente."), true);
    return;
  }

  await openConversation(id);
}

function expandMetricCard(title, value, description) {
  openModal(`
    <div class="expanded-header">
      <div class="expanded-header-left">
        <div class="expanded-header-kbadge"><span class="expanded-header-kbadge-dot"></span>MÉTRICA</div>
        <h2 class="expanded-header-title" id="expanded-modal-title">${escapeHtml(title)}</h2>
      </div>
      <button class="expanded-close" id="modal-close-btn">&times;</button>
    </div>
    <div class="expanded-body">
      <div class="modal-metric-center">
        <div class="modal-metric-value">${escapeHtml(value)}</div>
        <p class="modal-metric-desc">${escapeHtml(description)}</p>
      </div>
    </div>
    <div class="expanded-footer" style="justify-content:flex-end">
      <button class="btn primary" id="modal-done-btn">Fechar</button>
    </div>
  `);
  $("#modal-close-btn").onclick = closeModal;
  $("#modal-done-btn").onclick = closeModal;
}

let dashboardCacheData = null;
try {
  const _storedDash = localStorage.getItem("drexier_dashboard_cache");
  if (_storedDash) dashboardCacheData = JSON.parse(_storedDash);
} catch (_) {}

function renderDashboardData(d) {
  if (!d) return;
  dashboardCacheData = d;
  try {
    localStorage.setItem("drexier_dashboard_cache", JSON.stringify(d));
  } catch (_) {}

  const receivedMsgs = Number(d.messages_received) || 0;
  const sentMsgs = Number(d.messages_answered) || 0;
  const contacts = Number(d.total_contacts) || 0;
  const today = Number(d.today_contacts) || 0;
  const yest = Number(d.yesterday_contacts) || 0;
  const pending = Number(d.pending_count) || 0;
  const reqs = Array.isArray(d.pending_requests) ? d.pending_requests : [];

  // 1: Mensagens recebidas pelo agente
  const mMessages = $("#metric-messages");
  if (mMessages) mMessages.textContent = receivedMsgs;

  // 2: Mensagens atendidas/enviadas pela IA
  const mAi = $("#metric-ai-conversations");
  if (mAi) mAi.textContent = sentMsgs;

  // 3: Aquisições em janelas consecutivas de 24 horas
  const mToday = $("#metric-today");
  if (mToday) mToday.textContent = today;
  const cmpYest = $("#compare-yesterday");
  if (cmpYest) cmpYest.textContent = `24h anteriores: ${yest}`;

  // 4: Total de clientes adquiridos
  const mContacts = $("#metric-contacts");
  if (mContacts) mContacts.textContent = contacts;

  // 5: Pedidos pendentes / intenções
  const mPending = $("#metric-pending");
  if (mPending) mPending.textContent = pending;

  // 7: Taxa de conversão real
  const mConv = $("#metric-conversion-rate");
  if (mConv) {
    if (contacts > 0) {
      const convRate = Math.min(100, Math.round((pending / contacts) * 100));
      mConv.textContent = `${convRate}%`;
    } else {
      mConv.textContent = "0%";
    }
  }

  // Notificação no menu de navegação
  if (pending > 0 && activePage !== "messages") {
    $("#nav-messages-dot")?.classList.remove("hidden");
  }

  // Tornar os KPI cards clicáveis e expansíveis
  const metrics = $$(".kpi-card");
  const metricData = [
    { title: "Mensagens Recebidas", val: receivedMsgs, desc: "Total de mensagens recebidas dos clientes pelo agente." },
    { title: "Atendidas pela IA", val: sentMsgs, desc: "Total de mensagens enviadas autonomamente pelo agente de inteligência artificial." },
    { title: "Novos Clientes (24h)", val: `${today} (24h anteriores: ${yest})`, desc: "Novos contactos nas últimas 24 horas, comparados com as 24 horas imediatamente anteriores." },
    { title: "Clientes na Base", val: contacts, desc: "Número acumulado de contactos únicos que iniciaram conversa com o seu negócio." }
  ];

  metrics.forEach((m, i) => {
    m.classList.add("clickable-card");
    m.title = "Clique para expandir";
    m.setAttribute("role", "button");
    m.setAttribute("tabindex", "0");
    m.onkeydown = e => {
      if (e.key === "Enter" || e.key === " ") {
        e.preventDefault();
        m.click();
      }
    };
    if (m.id === "card-metric-pending") {
      m.onclick = () => openPendingConfirmationsModal();
    } else if (metricData[i]) {
      m.onclick = () => expandMetricCard(metricData[i].title, metricData[i].val, metricData[i].desc);
    }
  });

  renderBars("#dashboard-chart", [
    { date: "24h anteriores", count: yest },
    { date: "Últimas 24h", count: today }
  ]);

  // Atividade recente
  const actFeed = $("#dashboard-activity-feed");
  if (actFeed) {
    if (!reqs.length && contacts === 0 && receivedMsgs === 0 && sentMsgs === 0) {
      actFeed.innerHTML = `
        <div class="activity-item">
          <div class="activity-icon-bubble">
            <svg class="svg-icon" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><polyline points="20 6 9 17 4 12"></polyline></svg>
          </div>
          <div class="activity-info">
            <strong>Sistema Operacional Pronto</strong>
            <span class="muted">O agente e as integrações encontram-se prontos para receber mensagens.</span>
            <span class="activity-time">Hoje</span>
          </div>
        </div>
      `;
    } else {
      actFeed.innerHTML = "";
      reqs.slice(0, 5).forEach(r => {
        const item = document.createElement("div");
        item.className = "activity-item";
        item.innerHTML = `
          <div class="activity-icon-bubble" style="background:var(--violet-subtle); color:var(--lavender);">
            <svg class="svg-icon" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="12" cy="12" r="10"></circle><polyline points="12 6 12 12 14 14"></polyline></svg>
          </div>
          <div class="activity-info">
            <strong>${escapeHtml(r.name || r.contact_key)} · ${escapeHtml(r.request_type || "Pedido")}</strong>
            <span class="muted">${escapeHtml(r.details || "Pedido aguardando confirmação")}</span>
            <span class="activity-time">Ação requerida</span>
          </div>
        `;
        item.style.cursor = "pointer";
        item.onclick = () => openPendingConfirmationsModal();
        actFeed.appendChild(item);
      });
      if (contacts > 0) {
        const item = document.createElement("div");
        item.className = "activity-item";
        item.innerHTML = `
          <div class="activity-icon-bubble" style="background:var(--color-success-bg); color:var(--color-success);">
            <svg class="svg-icon" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M16 21v-2a4 4 0 0 0-4-4H5a4 4 0 0 0-4 4v2"></path><circle cx="8.5" cy="7" r="4"></circle><polyline points="17 11 19 13 23 9"></polyline></svg>
          </div>
          <div class="activity-info">
            <strong>${contacts} ${contacts === 1 ? 'cliente registado' : 'clientes registados'} na base</strong>
            <span class="muted">Histórico de conversas sincronizado em tempo real.</span>
            <span class="activity-time">Ativo</span>
          </div>
        `;
        actFeed.appendChild(item);
      }
    }
  }

  // Insights de IA do Negócio
  const insightsEl = $("#dashboard-insights");
  if (insightsEl) {
    let insightHtml = "";
    if (pending > 0) {
      insightHtml += `
        <div class="insight-box" style="border-left: 3px solid var(--color-warning);">
          <strong style="color:var(--color-warning);">${pending} ${pending === 1 ? 'Pedido Pendente' : 'Pedidos Pendentes'}</strong>
          <p>Existem intenções de compra capturadas pela IA aguardando validação oficial. <button type="button" class="btn primary xs" id="btn-insight-validate" style="margin-top:6px;">Validar Agora</button></p>
        </div>
      `;
    }
    if (sentMsgs > 0) {
      insightHtml += `
        <div class="insight-box">
          <strong>Atendimento Eficiente</strong>
          <p>Foram enviadas ${sentMsgs} respostas oficiais com alta fidelidade às diretrizes do catálogo.</p>
        </div>
      `;
    } else {
      insightHtml += `
        <div class="insight-box">
          <strong>Base de Conhecimento Ativa</strong>
          <p>Mantenha os cards de produtos e políticas atualizados para maximizar a precisão comercial do agente.</p>
        </div>
      `;
    }
    insightsEl.innerHTML = insightHtml;
    insightsEl.querySelector("#btn-insight-validate")?.addEventListener("click", () => openPendingConfirmationsModal());
  }

  const importantItems = Array.isArray(d.important_items) ? d.important_items : [];
  const importantBadge = $("#important-count-badge");
  if (importantBadge) importantBadge.textContent = String(importantItems.length);
  const importantList = $("#important-list");
  if (importantList) {
    if (!importantItems.length) {
      importantList.className = "empty";
      importantList.textContent = (window.t || ((s) => s))("Nenhum cliente com intenção detectada.");
    } else {
      importantList.className = "important-list";
      importantList.innerHTML = "";
      importantItems.forEach(item => {
        importantList.appendChild(createImportantClientElement(item));
      });
    }
  }

  const list = $("#pending-list");
  if (list) {
    if (!reqs.length) {
      list.className = "empty";
      list.textContent = "Nenhum pedido pendente.";
    } else {
      list.className = "pending-list";
      const fragment = document.createDocumentFragment();
      reqs.forEach(r => {
        const card = document.createElement("div");
        card.className = "pending-card clickable-card";
        const info = document.createElement("div");
        const h = document.createElement("strong");
        h.textContent = `${r.name || r.contact_key} · ${r.request_type}`;
        const p = document.createElement("p");
        p.textContent = r.details || "Sem detalhes adicionais";
        info.append(h, p);

        const btnGroup = document.createElement("div");
        btnGroup.style.display = "flex";
        btnGroup.style.gap = "8px";

        const btnDelete = document.createElement("button");
        btnDelete.type = "button";
        btnDelete.className = "btn-icon-danger pending-delete-btn";
        btnDelete.title = "Eliminar pedido";
        btnDelete.setAttribute("aria-label", `Eliminar pedido de ${r.name || r.contact_key}`);
        btnDelete.innerHTML = `<svg class="svg-icon" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><polyline points="3 6 5 6 21 6"></polyline><path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a1 1 0 0 1 1-1h4a1 1 0 0 1 1 1v2"></path></svg>`;
        btnDelete.onclick = async e => {
          e.stopPropagation();
          if (!confirm("Eliminar este pedido? Esta ação não pode ser desfeita.")) return;
          btnDelete.disabled = true;
          try {
            await api(`/api/conversions/${Number(r.id)}`, { method: "DELETE" });
            await loadDashboard();
            showNotice("Pedido eliminado com sucesso.");
          } catch (err) {
            showNotice(err.message, true);
            btnDelete.disabled = false;
          }
        };

        const btnManage = document.createElement("button");
        btnManage.className = "btn primary small";
        btnManage.textContent = "Validar com IA";
        btnManage.onclick = e => {
          e.stopPropagation();
          openPendingConfirmationsModal();
        };

        const btnResolve = document.createElement("button");
        btnResolve.className = "btn outline small";
        btnResolve.textContent = "Tratado";
        btnResolve.onclick = async e => {
          e.stopPropagation();
          try {
            await api(`/api/conversions/${r.id}/resolve`, { method: "POST" });
            showNotice("Pedido atualizado.");
            loadDashboard();
          } catch (err) {
            showNotice(err.message, true);
          }
        };

        btnGroup.append(btnDelete, btnManage, btnResolve);
        card.onclick = () => openPendingConfirmationsModal();
        card.append(info, btnGroup);
        fragment.append(card);
      });
      list.innerHTML = "";
      list.append(fragment);
    }
  }

  updateDashboardKnowledgeBanner();
  updateDashboardFrozenBanner(Boolean(d.email_needs_reconnect));
}

function updateDashboardFrozenBanner(needsReconnect) {
  isTokenNeedsReconnect = Boolean(needsReconnect);
  const banner = $("#dashboard-email-frozen-banner");
  if (banner) {
    banner.classList.toggle("hidden", !isTokenNeedsReconnect);
    const isEn = (window.DrexierI18n && typeof window.DrexierI18n.getLanguage === "function" && window.DrexierI18n.getLanguage() === "en") ||
                 localStorage.getItem("drexier_language") === "en";
    const titleEl = $("#dashboard-email-frozen-title");
    const descEl = $("#dashboard-email-frozen-desc");
    const btnEl = $("#btn-dash-reconnect-gmail");
    if (titleEl) {
      titleEl.textContent = isEn
        ? "Your account has been frozen — Reconnect Gmail"
        : "A sua conta foi congelada — Reconecte o Gmail";
    }
    if (descEl) {
      descEl.textContent = isEn
        ? "Your token expired after 7 days without logging in and the agent was paused. Disconnect and reconnect your Gmail to resume service."
        : "O token expirou após 7 dias sem entrar na conta e o agente foi pausado. Desconecte e reconecte o seu Gmail para reativar o atendimento.";
    }
    if (btnEl) {
      btnEl.textContent = isEn ? "Reconnect Gmail" : "Reconectar Gmail";
    }
  }
  syncGlobalAgentState();
}

$("#btn-dash-reconnect-gmail")?.addEventListener("click", async () => {
  await navigate("settings");
  $$("[data-setting]").forEach(x => x.classList.toggle("active", x.dataset.setting === "integration"));
  $$(".setting-panel").forEach(x => x.classList.toggle("hidden", x.id !== "setting-integration"));
  await loadEmailStatus();
});

async function loadDashboard() {
  const d = await api("/api/dashboard");
  renderDashboardData(d);
}

$("#btn-open-pending-modal")?.addEventListener("click", () => openPendingConfirmationsModal());


/* ============================================================
   MODAL DE MARCAÇÕES ADQUIRIDAS E HISTÓRICO TRATADO
   ============================================================ */
function formatBookingDateTime(value) {
  if (!value) return "";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "";
  try {
    const datePart = new Intl.DateTimeFormat("en-GB", {
      timeZone: "Europe/Lisbon",
      day: "2-digit",
      month: "2-digit",
      year: "numeric",
    }).format(date);
    const timePart = new Intl.DateTimeFormat("en-US", {
      timeZone: "Europe/Lisbon",
      hour: "numeric",
      minute: "2-digit",
      hour12: true,
    }).format(date);
    return `${datePart} ${timePart}`;
  } catch (err) {
    return "";
  }
}

function openBookingsModal() {
  // Marcações eliminadas por completo do software
}

async function openBookingConversation(contactId) {
  const id = Number(contactId);
  if (!Number.isInteger(id)) return;

  closeBookingsModal();
  await navigate("messages");
  if (!contactsCache.some(contact => Number(contact.id) === id)) {
    await loadContacts();
  }
  if (!contactsCache.some(contact => Number(contact.id) === id)) {
    showNotice((window.t || ((s) => s))("Não foi possível encontrar a conversa deste cliente."), true);
    return;
  }

  await openConversation(id);
}

function closeBookingsModal() {
  const modal = $("#bookings-expand-modal");
  if (modal) modal.classList.add("hidden");
  if ($("#card-expand-modal").classList.contains("hidden") && $("#pending-expand-modal").classList.contains("hidden")) {
    document.body.style.overflow = "";
  }
}

$("#close-bookings-modal")?.addEventListener("click", closeBookingsModal);
$("#bookings-expand-modal")?.addEventListener("click", e => {
  if (e.target === $("#bookings-expand-modal")) closeBookingsModal();
});

/* Modal Centralizado de Confirmação Automática / Alternativa com IA */
let pendingModalReturnFocus = null;

async function openPendingConfirmationsModal() {
  const modal = $("#pending-expand-modal");
  const modalBody = $("#pending-modal-body");
  if (!modal || !modalBody) return;

  const wasHidden = modal.classList.contains("hidden");
  if (wasHidden) {
    pendingModalReturnFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  }
  modal.classList.remove("hidden");
  document.body.style.overflow = "hidden";
  modalBody.setAttribute("aria-busy", "true");
  modalBody.innerHTML = '<div class="empty">A carregar pedidos pendentes...</div>';

  try {
    const d = await api("/api/dashboard");
    const requests = d.pending_requests || [];
    renderPendingModalList(requests);
  } catch (err) {
    modalBody.innerHTML = `<div class="empty error-notice">${escapeHtml(getGenericErrorMessage())}</div>`;
  } finally {
    modalBody.setAttribute("aria-busy", "false");
    if (wasHidden && !modal.classList.contains("hidden")) $("#close-pending-modal")?.focus();
  }
}

function closePendingConfirmationsModal() {
  const modal = $("#pending-expand-modal");
  if (modal) modal.classList.add("hidden");
  if ($("#card-expand-modal").classList.contains("hidden")) document.body.style.overflow = "";
  if (pendingModalReturnFocus?.isConnected) pendingModalReturnFocus.focus();
  pendingModalReturnFocus = null;
}

$("#close-pending-modal")?.addEventListener("click", closePendingConfirmationsModal);
$("#pending-expand-modal")?.addEventListener("click", e => {
  if (e.target === $("#pending-expand-modal")) closePendingConfirmationsModal();
});
window.addEventListener("keydown", e => {
  if (e.key === "Escape" && !$("#pending-expand-modal")?.classList.contains("hidden")) {
    closePendingConfirmationsModal();
  }
});

function renderPendingModalList(requests) {
  const modalBody = $("#pending-modal-body");
  modalBody.innerHTML = "";
  if (!requests.length) {
    modalBody.innerHTML = '<div class="empty">Nenhum pedido pendente de validação no momento. Todos os pedidos e agendamentos foram tratados.</div>';
    return;
  }

  requests.forEach(r => {
    const card = document.createElement("div");
    card.className = "pending-action-card";

    const header = document.createElement("div");
    header.className = "pending-action-card-header";

    const clientInfo = document.createElement("div");
    clientInfo.innerHTML = `<strong>${escapeHtml(r.name || r.contact_key)}</strong> <span class="muted" style="font-size:12px;">(${escapeHtml(r.contact_key)})</span>`;

    const typeBadge = document.createElement("span");
    typeBadge.className = "badge";
    typeBadge.style.background = "var(--violet-subtle)";
    typeBadge.style.color = "var(--color-primary)";
    typeBadge.textContent = r.request_type || "Marcação/Pedido";

    const headerActions = document.createElement("div");
    headerActions.className = "pending-action-header-actions";

    const deleteBtn = document.createElement("button");
    deleteBtn.type = "button";
    deleteBtn.className = "btn-icon-danger pending-delete-btn";
    deleteBtn.title = "Eliminar pedido";
    deleteBtn.setAttribute("aria-label", `Eliminar pedido de ${r.name || r.contact_key}`);
    deleteBtn.innerHTML = `<svg class="svg-icon" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><polyline points="3 6 5 6 21 6"></polyline><path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a1 1 0 0 1 1-1h4a1 1 0 0 1 1 1v2"></path></svg>`;
    deleteBtn.addEventListener("click", async () => {
      if (!confirm("Eliminar este pedido? Esta ação não pode ser desfeita.")) return;
      deleteBtn.disabled = true;
      try {
        await api(`/api/conversions/${Number(r.id)}`, { method: "DELETE" });
        card.remove();
        if (!modalBody.querySelector(".pending-action-card")) {
          modalBody.innerHTML = '<div class="empty">Nenhum pedido pendente de validação no momento. Todos os pedidos e agendamentos foram tratados.</div>';
        }
        await loadDashboard();
        showNotice("Pedido eliminado com sucesso.");
      } catch (err) {
        showNotice(err.message, true);
        deleteBtn.disabled = false;
      }
    });

    headerActions.append(typeBadge, deleteBtn);
    header.append(clientInfo, headerActions);

    const detailsBox = document.createElement("div");
    detailsBox.className = "modal-text-block";
    detailsBox.style.background = "#ffffff";
    detailsBox.style.padding = "10px 14px";
    detailsBox.style.border = "2px solid var(--border-arcade)";
    detailsBox.style.borderRadius = "var(--radius-sm)";
    detailsBox.style.fontSize = "13px";
    detailsBox.style.lineHeight = "1.5";
    detailsBox.textContent = r.details || "Pedido aguardando validação do proprietário.";

    if (r.status === "validating") {
      const validationStatus = document.createElement("p");
      validationStatus.className = "muted";
      validationStatus.textContent = "Validação em andamento. Não é necessário enviar outra confirmação.";
      card.append(header, detailsBox, validationStatus);
      modalBody.append(card);
      return;
    }

    // Caixa de mensagem manual (expansível quando o utilizador quer escrever a própria resposta)
    const manualBox = document.createElement("div");
    manualBox.className = "manual-reply-box hidden";
    manualBox.style.marginTop = "8px";
    manualBox.style.display = "none";
    manualBox.style.flexDirection = "column";
    manualBox.style.gap = "6px";

    const manualLabel = document.createElement("label");
    manualLabel.style.fontSize = "12px";
    manualLabel.style.fontWeight = "700";
    manualLabel.style.color = "var(--text-primary)";
    manualLabel.textContent = "Escreva a sua mensagem oficial de validação:";

    const manualInput = document.createElement("textarea");
    manualInput.rows = 3;
    manualInput.placeholder = "Ex: 'A sua marcação está confirmada para amanhã às 15h. Esperamos por si!'...";
    manualInput.style.width = "100%";
    manualInput.style.padding = "8px 12px";
    manualInput.style.border = "2px solid var(--border-arcade)";
    manualInput.style.borderRadius = "var(--radius-md)";

    const btnSendManual = document.createElement("button");
    btnSendManual.className = "btn primary small";
    btnSendManual.textContent = "Enviar Validação Manual";
    btnSendManual.onclick = async () => {
      const text = manualInput.value.trim();
      if (!text) {
        alert(getGenericErrorMessage());
        manualInput.focus();
        return;
      }
      btnSendManual.disabled = true;
      btnSendManual.textContent = "A enviar validação...";
      try {
        await api(`/api/conversions/${r.id}/action`, {
          method: "POST",
          body: JSON.stringify({ action: "confirm_manual", custom_note: text })
        });
        showNotice("Marcação validada manualmente e mensagem enviada com sucesso!");
        await openPendingConfirmationsModal();
        await loadDashboard();
      } catch (err) {
        showNotice(err.message, true);
        btnSendManual.disabled = false;
        btnSendManual.textContent = "Enviar Validação Manual";
      }
    };

    manualBox.append(manualLabel, manualInput, btnSendManual);

    const actions = document.createElement("div");
    actions.className = "pending-action-buttons";

    // Confirmação transacional determinística do pedido
    const btnConfirmAI = document.createElement("button");
    btnConfirmAI.className = "btn-confirm-action";
    btnConfirmAI.textContent = "Confirmar pedido";
    btnConfirmAI.title = "Envia uma confirmação baseada nos detalhes deste pedido";
    btnConfirmAI.onclick = async () => {
      btnConfirmAI.disabled = true;
      btnConfirmAI.textContent = "A confirmar pedido...";
      try {
        const res = await api(`/api/conversions/${r.id}/action`, {
          method: "POST",
          body: JSON.stringify({ action: "confirm", custom_note: "" })
        });
        showNotice(res.detail || "Pedido confirmado e cliente avisado.");
        await openPendingConfirmationsModal();
        await loadDashboard();
      } catch (err) {
        showNotice(err.message, true);
        btnConfirmAI.disabled = false;
        btnConfirmAI.textContent = "Confirmar pedido";
      }
    };

    // Opção 2: Escrever a própria mensagem de validação
    const btnToggleManual = document.createElement("button");
    btnToggleManual.className = "btn outline small";
    btnToggleManual.textContent = "Escrever Mensagem";
    btnToggleManual.onclick = () => {
      const isHidden = manualBox.style.display === "none";
      manualBox.style.display = isHidden ? "flex" : "none";
      if (isHidden) manualInput.focus();
    };

    // Opção 3: Marcar como Tratado (em caso de não haver disponibilidade ou vaga)
    const btnTreated = document.createElement("button");
    btnTreated.className = "btn outline small";
    btnTreated.textContent = "Tratado (Sem disponibilidade)";
    btnTreated.title = "Marcar como tratado caso não haja vaga ou produto disponível";
    btnTreated.style.marginLeft = "auto";
    btnTreated.onclick = async () => {
      try {
        await api(`/api/conversions/${r.id}/action`, {
          method: "POST",
          body: JSON.stringify({ action: "treated", custom_note: "" })
        });
        showNotice("Pedido marcado como tratado.");
        await openPendingConfirmationsModal();
        await loadDashboard();
      } catch (err) {
        showNotice(err.message, true);
      }
    };

    actions.append(btnConfirmAI, btnToggleManual, btnTreated);
    card.append(header, detailsBox, manualBox, actions);
    modalBody.append(card);
  });
}

/* Mensagens (V2 Minimalista, Rápida & Dinâmica) */
let contactsCache = [];
let activeContactsFilter = "all";
let contactsSearchQuery = "";
let humanTakeoverActive = false;
let conversationFetchSeq = 0;

function formatMsgShortTime(raw) {
  if (!raw) return "";
  const d = new Date(String(raw).replace(" ", "T"));
  if (Number.isNaN(d.getTime())) return String(raw).slice(11, 16) || String(raw);
  return d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
}

function formatMsgDayDivider(raw) {
  if (!raw) return "";
  const d = new Date(String(raw).replace(" ", "T"));
  if (Number.isNaN(d.getTime())) return String(raw).slice(0, 10);
  const tr = window.t || ((s) => s);
  const now = new Date();
  const todayStr = now.toDateString();
  const yest = new Date(now);
  yest.setDate(now.getDate() - 1);
  if (d.toDateString() === todayStr) return tr("Hoje");
  if (d.toDateString() === yest.toDateString()) return tr("Ontem");
  const lang = window.DrexierI18n?.getLanguage?.() === "en" ? "en-US" : "pt-PT";
  return d.toLocaleDateString(lang, { day: "2-digit", month: "short", year: d.getFullYear() !== now.getFullYear() ? "numeric" : undefined });
}

function formatContactTime(raw) {
  if (!raw) return "";
  const d = new Date(String(raw).replace(" ", "T"));
  if (Number.isNaN(d.getTime())) return "";
  const now = new Date();
  if (d.toDateString() === now.toDateString()) {
    return d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  }
  return d.toLocaleDateString([], { day: "2-digit", month: "2-digit" });
}

const READ_CONTACTS_STORAGE_KEY = "drexier_read_contacts_v1";

function getReadContactsMap() {
  try {
    const raw = localStorage.getItem(READ_CONTACTS_STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch {
    return {};
  }
}

function getContactReadSignature(contact) {
  if (!contact) return "";
  return `${contact.last_message_at || ""}|${contact.last_message || ""}`;
}

function isContactUnread(contact) {
  if (!contact || !contact.last_message) return false;
  if (contact.last_message_by_owner) return false;
  const map = getReadContactsMap();
  return map[String(contact.id)] !== getContactReadSignature(contact);
}

function markContactAsRead(contact) {
  if (!contact || !contact.id || !contact.last_message) return;
  const map = getReadContactsMap();
  const sig = getContactReadSignature(contact);
  if (map[String(contact.id)] === sig) return;
  map[String(contact.id)] = sig;
  try {
    localStorage.setItem(READ_CONTACTS_STORAGE_KEY, JSON.stringify(map));
  } catch {
    // Ignore storage quota errors
  }
}

function updateNavMessagesDot(contacts) {
  const hasUnread = (contacts || []).some(c => isContactUnread(c));
  if (hasUnread && activePage !== "messages") {
    $("#nav-messages-dot")?.classList.remove("hidden");
  } else if (!hasUnread) {
    $("#nav-messages-dot")?.classList.add("hidden");
  }
}

function getFilteredContacts(contacts) {
  let filtered = contacts || [];
  if (contactsSearchQuery) {
    const q = contactsSearchQuery.toLowerCase();
    filtered = filtered.filter(c =>
      (c.name && c.name.toLowerCase().includes(q)) ||
      (c.contact_key && c.contact_key.toLowerCase().includes(q)) ||
      (c.last_message && c.last_message.toLowerCase().includes(q))
    );
  }
  if (activeContactsFilter === "unread") {
    filtered = filtered.filter(c => isContactUnread(c));
  } else if (activeContactsFilter === "read") {
    filtered = filtered.filter(c => !isContactUnread(c));
  }
  return filtered;
}

function updateInboxCounts(contacts) {
  const allEl = $("#inbox-count-all");
  const unreadEl = $("#inbox-count-unread");
  const readEl = $("#inbox-count-read");
  const list = contacts || [];
  const total = list.length;
  const unread = list.filter(c => isContactUnread(c)).length;
  const read = total - unread;
  if (allEl) allEl.textContent = String(total);
  if (unreadEl) unreadEl.textContent = String(unread);
  if (readEl) readEl.textContent = String(read);
}

function resetConversationCanvas() {
  const tr = window.t || ((s) => s);
  selectedContact = null;
  const conv = $("#conversation");
  if (conv) {
    conv.className = "conversation msg-thread-v2 empty";
    conv.textContent = tr("Selecione uma conversa ao lado para visualizar o histórico de mensagens.");
  }
  const title = $("#conversation-title");
  if (title) title.textContent = tr("Selecione um cliente");
  const sub = $("#conversation-subtitle");
  if (sub) {
    sub.textContent = tr("Gmail Oficial");
    sub.dataset.copyValue = "";
  }
  const avatar = $("#conversation-avatar");
  if (avatar) avatar.classList.add("hidden");
  const delBtn = $("#btn-delete-conversation");
  if (delBtn) {
    delBtn.classList.add("hidden");
    delBtn.classList.remove("confirming");
    const span = delBtn.querySelector("span");
    if (span) span.textContent = tr("Eliminar");
  }
  $("#btn-scroll-bottom")?.classList.add("hidden");
  $$(".contact-card-item.active").forEach(el => el.classList.remove("active"));
}

async function deleteContactConversation(contactId) {
  const tr = window.t || ((s) => s);
  const prevContacts = contactsCache.slice();
  const wasSelected = selectedContact === contactId;
  contactsCache = contactsCache.filter(c => c.id !== contactId);
  delete conversationMessagesCache[contactId];
  if (wasSelected) {
    resetConversationCanvas();
    if (window.innerWidth <= 860) {
      $("#messages-canvas-col")?.classList.remove("active");
      $("#messages-inbox-col")?.classList.remove("hidden");
    }
  }
  renderContactsList(contactsCache);

  try {
    await api(`/api/contacts/${contactId}`, { method: "DELETE" });
    showNotice(tr("Conversa eliminada com sucesso."));
    loadDashboard().catch(() => {});
  } catch (err) {
    contactsCache = prevContacts;
    renderContactsList(contactsCache);
    showNotice(err.message, true);
  }
}

function renderContactsList(contacts) {
  const tr = window.t || ((s) => s);
  const list = $("#contacts-list");
  if (!list) return;

  updateInboxCounts(contacts);

  if (!contacts || !contacts.length) {
    list.innerHTML = "";
    list.className = "contact-card-grid msg-list-v2 empty";
    list.textContent = tr("Ainda não existem conversas registadas. Quando um cliente enviar um e-mail, ele aparecerá aqui.");
    return;
  }
  list.className = "contact-card-grid msg-list-v2";
  updateNavMessagesDot(contacts);

  const filtered = getFilteredContacts(contacts);
  if (!filtered.length) {
    list.innerHTML = `<div class="empty" style="padding:24px 16px; text-align:center; font-size:13px; color:var(--text-tertiary);">${escapeHtml(tr("Nenhuma conversa encontrada."))}</div>`;
    return;
  }

  const fragment = document.createDocumentFragment();
  filtered.forEach(c => {
    const isUnread = isContactUnread(c);
    const card = document.createElement("article");
    card.className = "contact-card-item";
    card.dataset.contactId = String(c.id);
    if (selectedContact === c.id) card.classList.add("active");
    if (isUnread) card.classList.add("is-unread");

    const initial = (c.name || c.contact_key || "C").trim()[0]?.toUpperCase() || "C";
    const avatar = document.createElement("div");
    avatar.className = "contact-card-avatar";
    avatar.textContent = initial;

    const info = document.createElement("div");
    info.className = "contact-card-info";

    const nameRow = document.createElement("div");
    nameRow.className = "contact-card-name-row";

    const name = document.createElement("div");
    name.className = "contact-card-name";
    name.textContent = c.name || c.contact_key;

    const time = document.createElement("span");
    time.className = "contact-card-time";
    time.textContent = formatContactTime(c.last_message_at || c.updated_at || c.created_at) || (c.contact_key.includes("@") ? "Gmail" : "");

    nameRow.append(name, time);

    const lastMsg = document.createElement("div");
    lastMsg.className = "contact-card-last-msg";
    lastMsg.textContent = c.last_message
      ? c.last_message.replace(/\s+/g, " ").trim()
      : (c.contact_key || tr("Sem mensagens ainda"));

    info.append(nameRow, lastMsg);

    const quickDel = document.createElement("button");
    quickDel.type = "button";
    quickDel.className = "contact-card-quick-del";
    quickDel.title = tr("Eliminar conversa");
    quickDel.setAttribute("aria-label", tr("Eliminar conversa"));
    quickDel.innerHTML = '<svg class="svg-icon" width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><polyline points="3 6 5 6 21 6"></polyline><path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a1 1 0 0 1 1-1h4a1 1 0 0 1 1 1v2"></path></svg>';
    let confirmTimer = null;
    quickDel.onclick = (ev) => {
      ev.stopPropagation();
      if (!quickDel.classList.contains("confirming")) {
        quickDel.classList.add("confirming");
        quickDel.textContent = tr("Confirmar?");
        clearTimeout(confirmTimer);
        confirmTimer = setTimeout(() => {
          quickDel.classList.remove("confirming");
          quickDel.innerHTML = '<svg class="svg-icon" width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><polyline points="3 6 5 6 21 6"></polyline><path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a1 1 0 0 1 1-1h4a1 1 0 0 1 1 1v2"></path></svg>';
        }, 3000);
        return;
      }
      clearTimeout(confirmTimer);
      deleteContactConversation(c.id);
    };

    card.append(avatar, info, quickDel);
    card.tabIndex = 0;
    card.setAttribute("role", "button");
    card.onclick = () => openConversation(c.id);
    card.onkeydown = (e) => {
      if (e.key === "Enter" || e.key === " ") {
        e.preventDefault();
        openConversation(c.id);
      } else if (e.key === "ArrowDown") {
        e.preventDefault();
        card.nextElementSibling?.focus();
      } else if (e.key === "ArrowUp") {
        e.preventDefault();
        card.previousElementSibling?.focus();
      }
    };
    fragment.append(card);
  });

  list.innerHTML = "";
  list.append(fragment);
}

async function loadContacts(keepChatOpen = true) {
  contactsCache = await api("/api/contacts");
  renderContactsList(contactsCache);
}

$("#refresh-contacts")?.addEventListener("click", () => loadContacts(true).catch(e => showNotice(e.message, true)));

// Search, filters & takeover listeners
(() => {
  const searchInput = $("#contacts-search-input");
  const clearSearchBtn = $("#btn-clear-contacts-search");
  searchInput?.addEventListener("input", () => {
    contactsSearchQuery = searchInput.value.trim();
    clearSearchBtn?.classList.toggle("hidden", !contactsSearchQuery);
    renderContactsList(contactsCache);
  });
  clearSearchBtn?.addEventListener("click", () => {
    if (searchInput) {
      searchInput.value = "";
      searchInput.focus();
    }
    contactsSearchQuery = "";
    clearSearchBtn.classList.add("hidden");
    renderContactsList(contactsCache);
  });

  $$(".inbox-filter-pill").forEach(pill => {
    pill.addEventListener("click", () => {
      $$(".inbox-filter-pill").forEach(p => p.classList.remove("active"));
      pill.classList.add("active");
      activeContactsFilter = pill.dataset.filter || "all";
      renderContactsList(contactsCache);
    });
  });

  const takeoverBtn = $("#btn-toggle-takeover");
  takeoverBtn?.addEventListener("click", () => {
    const tr = window.t || ((s) => s);
    humanTakeoverActive = !humanTakeoverActive;
    const liveDot = $("#live-status-dot");
    const liveBar = $("#conversation-live-status");
    const liveText = $("#live-status-text");
    if (humanTakeoverActive) {
      takeoverBtn.textContent = tr("Devolver à IA");
      takeoverBtn.className = "btn primary small msg-action-btn";
      if (liveDot) liveDot.className = "live-pulse-dot paused";
      if (liveBar) liveBar.classList.add("paused");
      if (liveText) liveText.textContent = tr("Modo manual ativo · A IA não responderá automaticamente");
      showNotice(tr("Assumiu o atendimento deste cliente. A IA não interferirá enquanto responder manualmente."));
    } else {
      takeoverBtn.textContent = tr("Assumir Atendimento");
      takeoverBtn.className = "btn outline small msg-action-btn";
      if (liveDot) liveDot.className = "live-pulse-dot";
      if (liveBar) liveBar.classList.remove("paused");
      if (liveText) liveText.textContent = tr("Atendimento oficial por e-mail ativo");
      showNotice(tr("Atendimento devolvido à IA Drexier. Respostas automáticas reativadas."));
    }
  });
})();

async function openConversation(id) {
  const tr = window.t || ((s) => s);
  selectedContact = id;
  const c = contactsCache.find(x => x.id === id);

  if (c) {
    markContactAsRead(c);
    updateInboxCounts(contactsCache);
    updateNavMessagesDot(contactsCache);
  }

  // Destacar instantaneamente sem reconstruir a lista
  $$(".contact-card-item").forEach(el => {
    const isMatch = Number(el.dataset.contactId) === id;
    el.classList.toggle("active", isMatch);
    if (isMatch) el.classList.remove("is-unread");
  });

  const titleEl = $("#conversation-title");
  if (titleEl) titleEl.textContent = c ? (c.name || c.contact_key) : tr("Conversa");

  const subEl = $("#conversation-subtitle");
  if (subEl) {
    subEl.textContent = c ? c.contact_key : tr("Gmail Oficial");
    subEl.dataset.copyValue = c ? c.contact_key : "";
  }

  const avatarEl = $("#conversation-avatar");
  if (avatarEl) {
    avatarEl.textContent = (c?.name || c?.contact_key || "C").trim()[0]?.toUpperCase() || "C";
    avatarEl.classList.remove("hidden");
  }

  const delBtn = $("#btn-delete-conversation");
  if (delBtn) {
    delBtn.classList.remove("hidden", "confirming");
    const span = delBtn.querySelector("span");
    if (span) span.textContent = tr("Eliminar");
  }

  if (window.innerWidth <= 860) {
    $("#messages-inbox-col")?.classList.add("hidden");
    $("#messages-canvas-col")?.classList.add("active");
  }

  await renderConversationMessages(id, true);
}

function buildConversationDOM(el, msgs, id, autoScroll) {
  const tr = window.t || ((s) => s);
  el.innerHTML = "";
  el.className = "conversation msg-thread-v2";

  if (!msgs.length) {
    el.className = "conversation msg-thread-v2 empty";
    el.textContent = tr("Sem mensagens nesta conversa.");
    return;
  }

  const fragment = document.createDocumentFragment();
  let lastDay = "";

  msgs.forEach(m => {
    const dayLabel = formatMsgDayDivider(m.created_at);
    if (dayLabel && dayLabel !== lastDay) {
      lastDay = dayLabel;
      const divider = document.createElement("div");
      divider.className = "msg-date-divider";
      const span = document.createElement("span");
      span.textContent = dayLabel;
      divider.append(span);
      fragment.append(divider);
    }

    const b = document.createElement("div");
    b.className = `bubble ${m.sender}`;

    const textNode = document.createElement("div");
    textNode.textContent = m.content;
    b.append(textNode);

    const footer = document.createElement("div");
    footer.className = "bubble-footer";

    const time = document.createElement("small");
    const senderLabel = m.sender === "customer"
      ? tr("Cliente")
      : m.sender === "agent"
        ? tr("IA Drexier")
        : tr("Proprietário (Você)");
    const shortTime = formatMsgShortTime(m.created_at);
    time.textContent = shortTime ? `${senderLabel} · ${shortTime}` : senderLabel;
    footer.append(time);

    const isValidated = (m.sender === "agent" || m.sender === "owner") && /confirmad|validad|agendad|reserva|sucesso/i.test(m.content);
    if (isValidated) {
      const vBadge = document.createElement("span");
      vBadge.className = "badge-validated-pill";
      vBadge.textContent = tr("✓ Validado");
      footer.append(vBadge);
    }

    const delBtn = document.createElement("button");
    delBtn.type = "button";
    delBtn.className = "btn-delete-msg";
    delBtn.title = tr("Eliminar esta mensagem");
    delBtn.innerHTML = '<svg class="svg-icon" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><polyline points="3 6 5 6 21 6"></polyline><path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a1 1 0 0 1 1-1h4a1 1 0 0 1 1 1v2"></path></svg>';
    let msgConfirmTimer = null;
    delBtn.onclick = async (ev) => {
      ev.stopPropagation();
      if (!delBtn.classList.contains("confirming")) {
        delBtn.classList.add("confirming");
        delBtn.textContent = tr("Confirmar?");
        clearTimeout(msgConfirmTimer);
        msgConfirmTimer = setTimeout(() => {
          delBtn.classList.remove("confirming");
          delBtn.innerHTML = '<svg class="svg-icon" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><polyline points="3 6 5 6 21 6"></polyline><path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a1 1 0 0 1 1-1h4a1 1 0 0 1 1 1v2"></path></svg>';
        }, 3000);
        return;
      }
      clearTimeout(msgConfirmTimer);
      b.style.opacity = "0.4";
      try {
        await api(`/api/messages/${m.id}`, { method: "DELETE" });
        showNotice(tr("Mensagem eliminada com sucesso."));
        conversationMessagesCache[id] = (conversationMessagesCache[id] || []).filter(x => x.id !== m.id);
        buildConversationDOM(el, conversationMessagesCache[id], id, false);
        loadContacts(true).catch(() => {});
      } catch (err) {
        b.style.opacity = "1";
        showNotice(err.message, true);
      }
    };
    footer.append(delBtn);

    b.append(footer);
    fragment.append(b);
  });

  el.append(fragment);

  if (autoScroll) {
    el.scrollTop = el.scrollHeight;
  }
  updateScrollBottomBtn();
}

function updateScrollBottomBtn() {
  const el = $("#conversation");
  const btn = $("#btn-scroll-bottom");
  if (!el || !btn) return;
  const distFromBottom = el.scrollHeight - el.scrollTop - el.clientHeight;
  btn.classList.toggle("hidden", distFromBottom < 140);
}

async function renderConversationMessages(id, autoScroll = true) {
  const el = $("#conversation");
  if (!el) return;
  const tr = window.t || ((s) => s);
  const fetchSeq = ++conversationFetchSeq;

  if (conversationMessagesCache[id]) {
    buildConversationDOM(el, conversationMessagesCache[id], id, autoScroll);
  } else {
    el.className = "conversation msg-thread-v2 empty";
    el.innerHTML = `<span class="pulse-indicator" style="display:inline-block; margin-right:8px;"></span>${escapeHtml(tr("A carregar histórico..."))}`;
  }

  try {
    const msgs = await api(`/api/contacts/${id}/messages`);
    if (fetchSeq !== conversationFetchSeq || selectedContact !== id) return;
    const prevJson = JSON.stringify(conversationMessagesCache[id] || []);
    const nextJson = JSON.stringify(msgs || []);
    conversationMessagesCache[id] = msgs;
    if (prevJson !== nextJson) {
      buildConversationDOM(el, msgs, id, autoScroll);
    }
  } catch (err) {
    if (fetchSeq !== conversationFetchSeq) return;
    if (!conversationMessagesCache[id]) {
      el.className = "conversation msg-thread-v2 empty";
      el.textContent = getGenericErrorMessage();
    }
  }
}

// Botão para voltar da conversa actual e regressar à lista de clientes (mobile)
$("#btn-back-to-inbox")?.addEventListener("click", () => {
  resetConversationCanvas();
  $("#messages-canvas-col")?.classList.remove("active");
  $("#messages-inbox-col")?.classList.remove("hidden");
  loadContacts(false).catch(() => {});
});

// Copiar e-mail do contacto ao clicar no subtítulo
$("#conversation-subtitle")?.addEventListener("click", async (e) => {
  const val = e.currentTarget.dataset.copyValue;
  if (!val) return;
  const tr = window.t || ((s) => s);
  try {
    await navigator.clipboard.writeText(val);
    showNotice(`${tr("Copiado")}: ${val}`);
  } catch {
    // ignore
  }
});

// Scroll-to-bottom listener & button
$("#conversation")?.addEventListener("scroll", updateScrollBottomBtn);
$("#btn-scroll-bottom")?.addEventListener("click", () => {
  const el = $("#conversation");
  if (el) el.scrollTo({ top: el.scrollHeight, behavior: "smooth" });
});

// Auto-resize composer + Ctrl/Cmd+Enter para enviar
const ownerReplyInputEl = $("#owner-reply-input");
ownerReplyInputEl?.addEventListener("input", () => {
  ownerReplyInputEl.style.height = "auto";
  ownerReplyInputEl.style.height = Math.min(ownerReplyInputEl.scrollHeight, 140) + "px";
});
ownerReplyInputEl?.addEventListener("keydown", (e) => {
  if ((e.ctrlKey || e.metaKey) && e.key === "Enter") {
    e.preventDefault();
    $("#owner-reply-form")?.requestSubmit();
  }
});

// Atalhos de teclado rápidos na aba Mensagens ("/" para pesquisar, "Escape" para limpar)
document.addEventListener("keydown", (e) => {
  if (activePage !== "messages") return;
  const tag = document.activeElement?.tagName;
  const isTyping = tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT";
  if (e.key === "/" && !isTyping) {
    e.preventDefault();
    $("#contacts-search-input")?.focus();
  } else if (e.key === "Escape" && document.activeElement === $("#contacts-search-input")) {
    const inp = $("#contacts-search-input");
    if (inp && inp.value) {
      inp.value = "";
      contactsSearchQuery = "";
      $("#btn-clear-contacts-search")?.classList.add("hidden");
      renderContactsList(contactsCache);
    } else {
      inp?.blur();
    }
  } else if ((e.key === "ArrowDown" || e.key === "ArrowUp") && document.activeElement === $("#contacts-search-input")) {
    const firstCard = $("#contacts-list .contact-card-item");
    if (firstCard) {
      e.preventDefault();
      firstCard.focus();
    }
  }
});

// Envio de resposta oficial direta do proprietário por e-mail
$("#owner-reply-form")?.addEventListener("submit", async e => {
  e.preventDefault();
  if (!paywallCheck()) return;
  const tr = window.t || ((s) => s);
  if (!selectedContact) {
    showNotice(tr("Selecione um cliente primeiro."), true);
    return;
  }
  const input = $("#owner-reply-input");
  const msg = input.value.trim();
  if (!msg) return;

  const btn = $("#btn-send-owner-reply");
  const btnSpan = btn?.querySelector("span");
  const originalText = btnSpan ? btnSpan.textContent : btn?.textContent;
  if (btn) btn.disabled = true;
  if (btnSpan) btnSpan.textContent = tr("A enviar...");

  try {
    const res = await api(`/api/contacts/${selectedContact}/reply`, {
      method: "POST",
      body: JSON.stringify({ message: msg })
    });
    input.value = "";
    input.style.height = "auto";
    showNotice(res.detail || tr("Resposta oficial entregue com sucesso no e-mail do cliente!"));
    await renderConversationMessages(selectedContact, true);
    loadContacts(true).catch(() => {});
  } catch (err) {
    showNotice(err.message, true);
  } finally {
    if (btn) btn.disabled = false;
    if (btnSpan && originalText) btnSpan.textContent = originalText;
  }
});

// Eliminar conversa completa (confirmação rápida inline de 2 cliques)
let deleteConvConfirmTimer = null;
$("#btn-delete-conversation")?.addEventListener("click", async (e) => {
  if (!selectedContact) return;
  const tr = window.t || ((s) => s);
  const btn = e.currentTarget;
  const span = btn.querySelector("span");
  if (!btn.classList.contains("confirming")) {
    btn.classList.add("confirming");
    if (span) span.textContent = tr("Confirmar?");
    clearTimeout(deleteConvConfirmTimer);
    deleteConvConfirmTimer = setTimeout(() => {
      btn.classList.remove("confirming");
      if (span) span.textContent = tr("Eliminar");
    }, 3000);
    return;
  }
  clearTimeout(deleteConvConfirmTimer);
  btn.classList.remove("confirming");
  if (span) span.textContent = tr("Eliminar");
  await deleteContactConversation(selectedContact);
});

// Suporte retrocompatível se existir algum formulário residual de conversão
$("#conversion-form")?.addEventListener("submit", async e => {
  e.preventDefault();
  if (!selectedContact) {
    showNotice("Selecione um cliente primeiro.", true);
    return;
  }
  const d = Object.fromEntries(new FormData(e.target));
  try {
    await api(`/api/contacts/${selectedContact}/conversion`, { method: "POST", body: JSON.stringify(d) });
    showNotice("Pedido registado no dashboard.");
    e.target.reset();
    await loadDashboard();
  } catch (err) {
    showNotice(err.message, true);
  }
});

/* Relatórios */
async function loadReports() {
  // Carrega as análises guardadas em memória no servidor
  try {
    const res = await api("/api/reports/analyses");
    renderAnalysesGrid(Array.isArray(res.analyses) ? res.analyses : []);
  } catch (_err) {
    // silencia; o grid ficará vazio
    renderAnalysesGrid([]);
  }
  setupFullAnalysisButton();
}

/* ============================================================
   SISTEMA DE ANÁLISES COMPLETAS IA — CARDS + MODAL
   ============================================================ */

function renderAnalysesGrid(analyses) {
  const grid = $("#reports-analyses-grid");
  const empty = $("#reports-analyses-empty");
  if (!grid || !empty) return;

  if (!analyses.length) {
    grid.classList.add("hidden");
    empty.classList.remove("hidden");
    return;
  }
  empty.classList.add("hidden");
  grid.classList.remove("hidden");
  grid.innerHTML = "";

  analyses.forEach(analysis => {
    const card = document.createElement("article");
    card.className = "analysis-report-card";
    card.dataset.analysisId = analysis.id;

    // Extrai o primeiro tema do relatório para preview
    const previewText = extractAnalysisPreview(analysis.report_content);

    const convPct = analysis.conversion_rate !== undefined ? analysis.conversion_rate : Math.max(0, 100 - (analysis.abandonment_rate || 0));
    const abandPct = analysis.abandonment_rate !== undefined ? analysis.abandonment_rate : Math.max(0, 100 - convPct);
    const clientCount = analysis.total_contacts !== undefined ? analysis.total_contacts : (analysis.total_contacts_30d || 0);

    card.innerHTML = `
      <div class="analysis-card-header">
        <div class="analysis-card-badge">
          <svg class="svg-icon" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5"><polygon points="13 2 3 14 12 14 11 22 21 10 12 10 13 2"></polygon></svg>
          <span>Análise IA Drexier</span>
        </div>
        <button class="analysis-card-delete" data-analysis-id="${escapeHtml(analysis.id)}" title="Eliminar análise" aria-label="Eliminar análise">
          <svg class="svg-icon" width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><polyline points="3 6 5 6 21 6"></polyline><path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a1 1 0 0 1 1-1h4a1 1 0 0 1 1 1v2"></path></svg>
        </button>
      </div>
      <div class="analysis-card-body" role="button" tabindex="0" aria-label="Abrir análise detalhada">
        <h3 class="analysis-card-title">Análise — ${escapeHtml(analysis.business_type || "Negócio")}</h3>
        <p class="analysis-card-meta">${escapeHtml(analysis.generated_at)}</p>
        <div class="analysis-card-stats">
          <span class="analysis-stat-pill"><strong>${clientCount}</strong> clientes</span>
          <span class="analysis-stat-pill pill-ok"><strong>${convPct}%</strong> conversão</span>
          <span class="analysis-stat-pill ${abandPct > 50 ? 'pill-danger' : 'pill-ok'}"><strong>${abandPct}%</strong> abandono</span>
        </div>
        <p class="analysis-card-preview">${escapeHtml(previewText)}</p>
        <span class="analysis-card-cta">Ver relatório corporativo completo →</span>
      </div>
    `;

    // Click no body abre o modal
    const body = card.querySelector(".analysis-card-body");
    body.addEventListener("click", () => openAnalysisModal(analysis));
    body.addEventListener("keydown", e => { if (e.key === "Enter" || e.key === " ") openAnalysisModal(analysis); });

    // Click no delete elimina
    const delBtn = card.querySelector(".analysis-card-delete");
    delBtn.addEventListener("click", async (e) => {
      e.stopPropagation();
      if (!confirm("Eliminar esta análise permanentemente?")) return;
      delBtn.disabled = true;
      try {
        await api(`/api/reports/analyses/${analysis.id}`, { method: "DELETE" });
        card.style.opacity = "0";
        card.style.transform = "scale(0.95)";
        card.style.transition = "opacity 0.25s, transform 0.25s";
        setTimeout(() => {
          card.remove();
          if (!grid.children.length) {
            grid.classList.add("hidden");
            empty.classList.remove("hidden");
          }
        }, 260);
      } catch (err) {
        showNotice(err.message, true);
        delBtn.disabled = false;
      }
    });

    grid.append(card);
  });
}

function extractAnalysisPreview(content) {
  if (!content) return "Clique para ver a análise completa.";
  // Remove títulos markdown e recupera primeiro parágrafo relevante
  const lines = content.split("\n")
    .map(l => l.replace(/^#{1,4}\s+/, "").replace(/\*\*/g, "").trim())
    .filter(l => l.length > 15 && !l.startsWith("1.") && !l.startsWith("Tema"));
  const first = lines[0] || content.slice(0, 160);
  return first.length > 180 ? first.slice(0, 180) + "…" : first;
}

let _currentAnalysisForPdf = null;

function openAnalysisModal(analysis) {
  const modal = $("#analysis-detail-modal");
  const modalBody = $("#analysis-modal-body");
  const modalMeta = $("#analysis-modal-meta");
  if (!modal || !modalBody) return;

  _currentAnalysisForPdf = analysis;
  modalMeta.textContent = `${analysis.generated_at} · ${analysis.business_type || ""}`;
  renderAnalysisContent(modalBody, analysis.report_content);

  modal.classList.remove("hidden");
  document.body.style.overflow = "hidden";
}

function closeAnalysisModal() {
  const modal = $("#analysis-detail-modal");
  if (modal) modal.classList.add("hidden");
  document.body.style.overflow = "";
  _currentAnalysisForPdf = null;
}

function renderAnalysisContent(container, content) {
  container.innerHTML = "";
  if (!content) {
    container.innerHTML = '<p class="muted">Sem conteúdo disponível para este relatório.</p>';
    return;
  }
  const sections = content.split(/\n(?=##\s+)/);
  sections.forEach(sec => {
    if (!sec.trim()) return;
    const div = document.createElement("div");
    div.className = "strategic-report-section";
    
    // Processa markdown e títulos dos 5 temas
    let lines = sec.split("\n");
    let html = "";
    lines.forEach(l => {
      const line = l.trim();
      if (!line) {
        html += "<br>";
      } else if (line.startsWith("## ")) {
        const title = line.replace(/^##\s+/, "").replace(/\*\*/g, "");
        html += `<h3><span class="report-theme-badge">Tema</span> ${escapeHtml(title)}</h3>`;
      } else if (line.startsWith("### ")) {
        const sub = line.replace(/^###\s+/, "").replace(/\*\*/g, "");
        html += `<h4>${escapeHtml(sub)}</h4>`;
      } else if (line.startsWith("# ")) {
        const h = line.replace(/^#\s+/, "").replace(/\*\*/g, "");
        html += `<h2 style="font-size:18px; margin:0 0 10px; font-weight:800;">${escapeHtml(h)}</h2>`;
      } else if (/^[•\-\*]\s+/.test(line)) {
        let bText = line.replace(/^[•\-\*]\s+/, "");
        let safe = escapeHtml(bText).replace(/\*\*(.+?)\*\*/g, "<strong>$1</strong>");
        html += `<div class="report-bullet-item"><span class="report-bullet-dot">•</span><div>${safe}</div></div>`;
      } else if (/^\d+\.\s+/.test(line)) {
        let numMatch = line.match(/^\d+\./)[0];
        let safe = escapeHtml(line).replace(/\*\*(.+?)\*\*/g, "<strong>$1</strong>");
        html += `<div class="report-bullet-item"><span class="report-bullet-dot" style="font-size:12px; font-weight:bold; min-width:18px;">${numMatch}</span><div>${safe.replace(/^\d+\.\s*/, "")}</div></div>`;
      } else {
        let safe = escapeHtml(line).replace(/\*\*(.+?)\*\*/g, "<strong>$1</strong>");
        html += `<p class="report-paragraph">${safe}</p>`;
      }
    });

    // SEC C6: Sanitização rigorosa com DOMPurify antes de inserir no DOM
    div.innerHTML = typeof DOMPurify !== "undefined" ? DOMPurify.sanitize(html) : html;
    container.append(div);
  });
}

// Listeners do modal de análise
$("#close-analysis-modal")?.addEventListener("click", closeAnalysisModal);
$("#analysis-detail-modal")?.addEventListener("click", e => {
  if (e.target === $("#analysis-detail-modal")) closeAnalysisModal();
});
$("#btn-analysis-modal-pdf")?.addEventListener("click", () => {
  if (!_currentAnalysisForPdf) return;
  const safeName = (_currentAnalysisForPdf.business_type || "drexier").toLowerCase().replace(/[^a-z0-9]/g, "-");
  const filename = `relatorio-estrategico-${safeName}-${Date.now()}.pdf`;
  makeCorporateReportPdf(_currentAnalysisForPdf, filename);
});

$("#btn-analysis-modal-delete")?.addEventListener("click", async () => {
  if (!_currentAnalysisForPdf) return;
  const idToDelete = _currentAnalysisForPdf.id;
  if (!confirm("Eliminar esta análise permanentemente?")) return;
  const btn = $("#btn-analysis-modal-delete");
  if (btn) btn.disabled = true;
  try {
    await api(`/api/reports/analyses/${idToDelete}`, { method: "DELETE" });
    closeAnalysisModal();
    showNotice("Análise eliminada com sucesso.");
    await loadReports();
  } catch (err) {
    showNotice(err.message || "Erro ao eliminar análise.", true);
  } finally {
    if (btn) btn.disabled = false;
  }
});

function setupFullAnalysisButton() {
  const btn = $("#btn-generate-full-analysis");
  if (!btn || btn.dataset.bound) return;
  btn.dataset.bound = "true";

  const newBtn = btn.cloneNode(true);
  btn.parentNode.replaceChild(newBtn, btn);
  newBtn.addEventListener("click", async () => {
    if (!paywallCheck()) return;
    newBtn.disabled = true;
    const span = newBtn.querySelector("span");
    const orig = span ? span.textContent : newBtn.textContent;
    if (span) span.textContent = "A analisar conversas…";
    else newBtn.textContent = "A analisar conversas…";
    try {
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), 90000);
      const res = await api("/api/reports/generate-full-analysis", {
        method: "POST",
        body: JSON.stringify({}),
        signal: controller.signal,
      }).finally(() => clearTimeout(timeout));
      if (res.ok && res.analysis) {
        showNotice("Análise gerada com sucesso!");
        // Recarrega lista
        const listRes = await api("/api/reports/analyses");
        renderAnalysesGrid(Array.isArray(listRes.analyses) ? listRes.analyses : []);
      } else {
        showNotice("Não foi possível gerar a análise.", true);
      }
    } catch (err) {
      showNotice(err.message || "Erro ao gerar análise.", true);
    } finally {
      newBtn.disabled = false;
      if (span) span.textContent = orig;
      else newBtn.textContent = orig;
    }
  });
}

function encodePdfWinAnsi(str) {
  if (!str) return "";
  const winAnsi = {
    'á': '\\341', 'à': '\\340', 'ã': '\\343', 'â': '\\342', 'ä': '\\344',
    'é': '\\351', 'è': '\\350', 'ê': '\\352', 'ë': '\\353',
    'í': '\\355', 'ì': '\\354', 'î': '\\356', 'ï': '\\357',
    'ó': '\\363', 'ò': '\\362', 'õ': '\\365', 'ô': '\\364', 'ö': '\\366',
    'ú': '\\372', 'ù': '\\371', 'û': '\\373', 'ü': '\\374',
    'ç': '\\347',
    'Á': '\\301', 'À': '\\300', 'Ã': '\\303', 'Â': '\\302', 'Ä': '\\304',
    'É': '\\311', 'È': '\\310', 'Ê': '\\312', 'Ë': '\\313',
    'Í': '\\315', 'Ì': '\\314', 'Î': '\\316', 'Ï': '\\317',
    'Ó': '\\323', 'Ò': '\\322', 'Õ': '\\325', 'Ô': '\\324', 'Ö': '\\326',
    'Ú': '\\332', 'Ù': '\\331', 'Û': '\\333', 'Ü': '\\334',
    'Ç': '\\307',
    '—': '\\227', '–': '\\226', '•': '\\225', '€': '\\200', 'º': '\\272', 'ª': '\\252'
  };
  let res = "";
  for (let i = 0; i < str.length; i++) {
    const ch = str[i];
    if (ch === '\\' || ch === '(' || ch === ')') {
      res += '\\' + ch;
    } else if (winAnsi[ch]) {
      res += winAnsi[ch];
    } else {
      const code = ch.charCodeAt(0);
      if (code >= 32 && code <= 126) {
        res += ch;
      } else {
        res += " ";
      }
    }
  }
  return res;
}

function wrapPdfText(text, maxChars) {
  if (!text) return [];
  const words = text.split(/\s+/);
  const lines = [];
  let current = "";
  for (const w of words) {
    if (!current) {
      current = w;
    } else if ((current + " " + w).length <= maxChars) {
      current += " " + w;
    } else {
      lines.push(current);
      current = w;
    }
  }
  if (current) lines.push(current);
  return lines;
}

/* GERADOR DE PDF CORPORATIVO, ORGANIZADO E ESTILIZADO (PADRÃO DREXIER ENTERPRISE) */
function makeCorporateReportPdf(analysis, filename) {
  const pages = [];
  let currentCmds = [];

  function startPage(isFirst) {
    currentCmds = [];
    pages.push(currentCmds);

    if (isFirst) {
      // 1. BANNER CORPORATIVO TOPO (Deep Slate #171923)
      currentCmds.push("0.09 0.10 0.14 rg", "40 752 515 48 re f");
      // Badge Pill (Lime #C9F36A)
      currentCmds.push("0.79 0.95 0.42 rg", "400 766 142 20 re f");
      currentCmds.push("0.09 0.10 0.14 RG", "1 w", "400 766 142 20 re S");
      currentCmds.push("BT", "/F2 8 Tf", "0.09 0.10 0.14 rg", "410 772 Td", `(${encodePdfWinAnsi("AUDITORIA COMERCIAL")}) Tj`, "ET");
      
      // Marca Drexier Enterprise
      currentCmds.push("BT", "/F2 13 Tf", "1 1 1 rg", "54 772 Td", `(${encodePdfWinAnsi("DREXIER ENTERPRISE AI")}) Tj`, "ET");
      currentCmds.push("BT", "/F1 7.5 Tf", "0.78 0.80 0.85 rg", "54 760 Td", `(${encodePdfWinAnsi("INTELIGÊNCIA COMERCIAL E AUDITORIA DE ATENDIMENTO")}) Tj`, "ET");

      // 2. TÍTULO EXECUTIVO & METADADOS
      currentCmds.push("BT", "/F2 15 Tf", "0.09 0.10 0.14 rg", "40 724 Td", `(${encodePdfWinAnsi("Relatório Executivo de Inteligência Comercial e Desempenho")}) Tj`, "ET");
      const metaLine = `Negócio: ${analysis.business_name || "Empresa"}  ·  Segmento: ${analysis.business_type || "Serviços e Vendas"}  ·  Emitido em: ${analysis.generated_at || ""}`;
      currentCmds.push("BT", "/F1 8.5 Tf", "0.40 0.42 0.48 rg", "40 708 Td", `(${encodePdfWinAnsi(metaLine)}) Tj`, "ET");

      // 3. DASHBOARD DE KPIS EXECUTIVOS (3 CARDS LADO A LADO COM BORDA ESCURA)
      const convPct = analysis.conversion_rate !== undefined ? analysis.conversion_rate : Math.max(0, 100 - (analysis.abandonment_rate || 0));
      const abandPct = analysis.abandonment_rate !== undefined ? analysis.abandonment_rate : Math.max(0, 100 - convPct);
      const totalCli = analysis.total_contacts !== undefined ? analysis.total_contacts : (analysis.total_contacts_30d || 0);

      // Card 1: Universo de Clientes
      currentCmds.push("0.98 0.97 0.95 rg", "40 644 162 52 re f");
      currentCmds.push("0.09 0.10 0.14 RG", "1.5 w", "40 644 162 52 re S");
      currentCmds.push("BT", "/F2 7 Tf", "0.45 0.45 0.50 rg", "50 682 Td", `(${encodePdfWinAnsi("CLIENTES ANALISADOS")}) Tj`, "ET");
      currentCmds.push("BT", "/F2 14 Tf", "0.09 0.10 0.14 rg", "50 663 Td", `(${encodePdfWinAnsi(`${totalCli} clientes`)}) Tj`, "ET");
      currentCmds.push("BT", "/F1 6.5 Tf", "0.55 0.55 0.60 rg", "50 652 Td", `(${encodePdfWinAnsi("Conversas auditadas na base")}) Tj`, "ET");

      // Card 2: Conversões Confirmadas
      currentCmds.push("0.98 0.97 0.95 rg", "216 644 162 52 re f");
      currentCmds.push("0.09 0.10 0.14 RG", "1.5 w", "216 644 162 52 re S");
      currentCmds.push("BT", "/F2 7 Tf", "0.45 0.45 0.50 rg", "226 682 Td", `(${encodePdfWinAnsi("CONVERSÕES CONFIRMADAS")}) Tj`, "ET");
      currentCmds.push("BT", "/F2 14 Tf", "0.09 0.50 0.25 rg", "226 663 Td", `(${encodePdfWinAnsi(`${analysis.confirmed_orders || 0} confirmadas`)}) Tj`, "ET");
      currentCmds.push("BT", "/F1 6.5 Tf", "0.55 0.55 0.60 rg", "226 652 Td", `(${encodePdfWinAnsi("Pedidos e marcações fechadas")}) Tj`, "ET");

      // Card 3: Taxa de Conversão & Abandono
      currentCmds.push("0.98 0.97 0.95 rg", "393 644 162 52 re f");
      currentCmds.push("0.09 0.10 0.14 RG", "1.5 w", "393 644 162 52 re S");
      currentCmds.push("BT", "/F2 7 Tf", "0.45 0.45 0.50 rg", "403 682 Td", `(${encodePdfWinAnsi("TAXA DE CONVERSÃO / ABANDONO")}) Tj`, "ET");
      currentCmds.push("BT", "/F2 14 Tf", "0.46 0.34 0.91 rg", "403 663 Td", `(${encodePdfWinAnsi(`${convPct}%`)}) Tj`, "ET");
      currentCmds.push("BT", "/F1 6.5 Tf", "0.55 0.55 0.60 rg", "403 652 Td", `(${encodePdfWinAnsi(`Abandono estimado: ${abandPct}%`)}) Tj`, "ET");

      // Linha divisória fina
      currentCmds.push("0.85 0.85 0.88 rg", "40 630 515 1 re f");
    } else {
      // Topo das páginas seguintes: cabeçalho discreto
      currentCmds.push("BT", "/F2 8 Tf", "0.45 0.45 0.50 rg", "40 802 Td", `(${encodePdfWinAnsi(`Drexier AI · Relatório Estratégico Corporativo — ${analysis.business_name || "Empresa"}`)}) Tj`, "ET");
      currentCmds.push("0.85 0.85 0.88 rg", "40 794 515 0.5 re f");
    }
  }

  // Inicia primeira página
  startPage(true);
  let curY = 612;

  // Processa as seções e linhas de conteúdo
  const rawLines = (analysis.report_content || "").split("\n");
  for (let i = 0; i < rawLines.length; i++) {
    const raw = rawLines[i].trim();
    if (!raw) {
      curY -= 6;
      continue;
    }

    // Título de Tema Principal (## ...)
    if (raw.startsWith("## ")) {
      const themeTitle = raw.replace(/^##\s+/, "").replace(/\*\*/g, "").trim();
      if (curY < 120) {
        startPage(false);
        curY = 770;
      } else {
        curY -= 14;
      }

      // Banner estilizado de seção
      currentCmds.push("0.46 0.34 0.91 rg", `40 ${curY - 3} 4 22 re f`); // barra roxa
      currentCmds.push("0.95 0.95 0.97 rg", `44 ${curY - 3} 511 22 re f`); // fundo cinza suave
      currentCmds.push("0.85 0.85 0.88 RG", "0.5 w", `40 ${curY - 3} 515 22 re S`); // contorno
      currentCmds.push("BT", "/F2 10.5 Tf", "0.09 0.10 0.14 rg", `52 ${curY + 4} Td`, `(${encodePdfWinAnsi(themeTitle)}) Tj`, "ET");
      curY -= 30;
      continue;
    }

    // Subtítulo (### ...)
    if (raw.startsWith("### ")) {
      const subTitle = raw.replace(/^###\s+/, "").replace(/\*\*/g, "").trim();
      if (curY < 85) {
        startPage(false);
        curY = 770;
      } else {
        curY -= 6;
      }
      currentCmds.push("BT", "/F2 9.5 Tf", "0.25 0.26 0.32 rg", `40 ${curY} Td`, `(${encodePdfWinAnsi(subTitle)}) Tj`, "ET");
      curY -= 15;
      continue;
    }

    // Itens de Lista / Marcadores (•, -, *)
    if (/^[•\-\*]\s+/.test(raw) || /^\d+\.\s+/.test(raw)) {
      const isNum = /^\d+\.\s+/.test(raw);
      const marker = isNum ? raw.match(/^\d+\./)[0] : "•";
      const clean = raw.replace(/^[•\-\*]\s+/, "").replace(/^\d+\.\s+/, "").replace(/\*\*/g, "").trim();
      const wrapped = wrapPdfText(clean, 82);
      for (let j = 0; j < wrapped.length; j++) {
        if (curY < 60) {
          startPage(false);
          curY = 770;
        }
        if (j === 0) {
          currentCmds.push("BT", `/F2 ${isNum ? 8 : 10} Tf`, "0.46 0.34 0.91 rg", `42 ${curY} Td`, `(${encodePdfWinAnsi(marker)}) Tj`, "ET");
        }
        currentCmds.push("BT", "/F1 8.8 Tf", "0.15 0.16 0.20 rg", `54 ${curY} Td`, `(${encodePdfWinAnsi(wrapped[j])}) Tj`, "ET");
        curY -= 13;
      }
      curY -= 3;
      continue;
    }

    // Parágrafo Normal
    const cleanPara = raw.replace(/\*\*/g, "").trim();
    const wrappedPara = wrapPdfText(cleanPara, 90);
    for (let k = 0; k < wrappedPara.length; k++) {
      if (curY < 60) {
        startPage(false);
        curY = 770;
      }
      currentCmds.push("BT", "/F1 8.8 Tf", "0.15 0.16 0.20 rg", `40 ${curY} Td`, `(${encodePdfWinAnsi(wrappedPara[k])}) Tj`, "ET");
      curY -= 13;
    }
    curY -= 4;
  }

  // Rodapé em TODAS as páginas com paginação total
  const totalPages = pages.length;
  pages.forEach((pageCmds, idx) => {
    pageCmds.push("0.85 0.85 0.88 rg", "40 38 515 0.5 re f");
    pageCmds.push("BT", "/F1 7.5 Tf", "0.50 0.52 0.56 rg", "40 26 Td", `(${encodePdfWinAnsi("Drexier Enterprise AI · Documento Corporativo Confidencial · 100% Baseado em Dados Reais")}) Tj`, "ET");
    const pageStr = `Página ${idx + 1} de ${totalPages}`;
    pageCmds.push("BT", "/F2 7.5 Tf", "0.35 0.36 0.40 rg", "495 26 Td", `(${encodePdfWinAnsi(pageStr)}) Tj`, "ET");
  });

  // Monta objetos do arquivo PDF
  const pageObjectIds = pages.map((_, i) => 6 + i * 2);
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    `<< /Type /Pages /Kids [${pageObjectIds.map(id => `${id} 0 R`).join(" ")}] /Count ${pages.length} >>`,
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>",
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold /Encoding /WinAnsiEncoding >>",
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Oblique /Encoding /WinAnsiEncoding >>",
  ];

  pages.forEach((cmds, idx) => {
    const pageId = 6 + idx * 2;
    const contentId = pageId + 1;
    const streamContent = cmds.join("\n");
    objects.push(
      `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Resources << /Font << /F1 3 0 R /F2 4 0 R /F3 5 0 R >> >> /Contents ${contentId} 0 R >>`
    );
    objects.push(
      `<< /Length ${streamContent.length} >>\nstream\n${streamContent}\nendstream`
    );
  });

  let pdf = "%PDF-1.4\n";
  const offsets = [0];
  objects.forEach((obj, idx) => {
    offsets.push(pdf.length);
    pdf += `${idx + 1} 0 obj\n${obj}\nendobj\n`;
  });
  const xrefOffset = pdf.length;
  pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  offsets.slice(1).forEach(offset => {
    pdf += `${String(offset).padStart(10, "0")} 00000 n \n`;
  });
  pdf += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefOffset}\n%%EOF`;

  const blob = new Blob([pdf], { type: "application/pdf" });
  const fileUrl = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = fileUrl;
  link.download = filename;
  link.click();
  setTimeout(() => URL.revokeObjectURL(fileUrl), 2000);
}

function makeReportPdf(lines, filename) {
  // Wrapper para outras exportações simples
  const analysisObj = {
    business_name: "Drexier",
    business_type: "Relatório Comercial",
    generated_at: new Date().toLocaleDateString("pt-PT"),
    total_contacts: lines.length,
    confirmed_orders: 0,
    conversion_rate: 100,
    abandonment_rate: 0,
    report_content: Array.isArray(lines) ? lines.join("\n") : String(lines)
  };
  makeCorporateReportPdf(analysisObj, filename);
}

function renderProductsReport(report) {
  const grid = $("#reports-top-products");
  const button = $("#btn-generate-products-report");
  const items = Array.isArray(report.items) ? report.items : [];
  grid.innerHTML = items.length
    ? `<ol class="report-results-list">${items.map(item => `<li><strong>${escapeHtml(item.name)}</strong> <span class="muted">— ${escapeHtml(item.type)} · ${escapeHtml(item.result)} · ${Number(item.count) || 1}</span></li>`).join("")}</ol>`
    : `<p class="empty">${escapeHtml(report.message || "Não foi possível identificar produtos vendidos ou serviços solicitados nas conversas analisadas.")}</p>`;
  const download = document.createElement("button");
  download.type = "button";
  download.className = "btn outline small";
  download.textContent = "Descarregar lista em PDF";
  download.addEventListener("click", () => {
    const lines = ["Produtos e serviços mais vendidos ou solicitados", "", ...items.map((item, index) => `${index + 1}. ${item.name} - ${item.type}: ${item.result} (${item.count})`)];
    makeReportPdf(lines, "relatorio-produtos-servicos.pdf");
    grid.classList.add("hidden");
    grid.innerHTML = "";
    button.classList.remove("hidden");
    showNotice("Lista descarregada em PDF. A análise temporária foi fechada e não foi guardada.");
  });
  grid.append(download);
  button.classList.add("hidden");
  grid.classList.remove("hidden");
}

function renderApproachesReport(report) {
  const grid = $("#reports-best-approaches");
  const sections = [
    ["Abordagens associadas a conversões", report.successful],
    ["Abordagens associadas a abandono ou ausência de conversão", report.abandoned],
  ];
  grid.innerHTML = sections.map(([title, approaches]) => `
    <section class="approach-report-group">
      <h3>${title}</h3>
      ${Array.isArray(approaches) && approaches.length ? approaches.map(item => `
        <article class="approach-report-item">
          <strong>${escapeHtml(item.label)}</strong>
          <p>${escapeHtml(item.description)}</p>
          ${item.evidence ? `<p class="muted">${escapeHtml(item.evidence)}</p>` : ""}
        </article>`).join("") : `<p class="muted">Sem evidência suficiente nas conversas analisadas.</p>`}
    </section>`).join("");
  if (report.recommended_style) {
    const adopt = document.createElement("button");
    adopt.type = "button";
    adopt.className = "btn primary small";
    adopt.dataset.adoptStyle = report.recommended_style;
    adopt.textContent = "Adotar estilo de abordagem";
    grid.append(adopt);
  }
  grid.classList.remove("hidden");
}

function setupConversationAnalysisReports() {
  const productsButton = $("#btn-generate-products-report");
  if (productsButton && !productsButton.dataset.bound) {
    productsButton.dataset.bound = "true";
    productsButton.addEventListener("click", async () => {
      productsButton.disabled = true;
      productsButton.textContent = "A analisar conversas...";
      try {
        const controller = new AbortController();
        const timeout = setTimeout(() => controller.abort(), 60000);
        const report = await api("/api/reports/products-services", {
          method: "POST",
          body: JSON.stringify({}),
          signal: controller.signal,
        }).finally(() => clearTimeout(timeout));
        renderProductsReport(report);
      } catch (error) {
        showNotice(error.message || "Não foi possível gerar a lista.", true);
      } finally {
        productsButton.disabled = false;
        productsButton.textContent = "Gerar relatório de produtos e serviços";
      }
    });
  }

  const approachesButton = $("#btn-generate-approaches-report");
  if (approachesButton && !approachesButton.dataset.bound) {
    approachesButton.dataset.bound = "true";
    approachesButton.addEventListener("click", async () => {
      approachesButton.disabled = true;
      approachesButton.textContent = "A analisar conversas...";
      try {
        const controller = new AbortController();
        const timeout = setTimeout(() => controller.abort(), 60000);
        const report = await api("/api/reports/approaches", {
          method: "POST",
          body: JSON.stringify({}),
          signal: controller.signal,
        }).finally(() => clearTimeout(timeout));
        renderApproachesReport(report);
        approachesButton.classList.add("hidden");
      } catch (error) {
        showNotice(error.message || "Não foi possível analisar as abordagens.", true);
      } finally {
        approachesButton.disabled = false;
        approachesButton.textContent = "Analisar abordagens com IA";
      }
    });
  }

  const approachesGrid = $("#reports-best-approaches");
  if (approachesGrid && !approachesGrid.dataset.bound) {
    approachesGrid.dataset.bound = "true";
    approachesGrid.addEventListener("click", async event => {
      const adoptButton = event.target.closest("[data-adopt-style]");
      if (!adoptButton || !paywallCheck()) return;
      adoptButton.disabled = true;
      try {
        await api("/api/reports/adopted-approach", {
          method: "POST",
          body: JSON.stringify({ style: adoptButton.dataset.adoptStyle }),
        });
        me = await api("/api/me", { cache: "no-store" });
        fillSettings();
        showNotice("Estilo de abordagem adotado. Pode desfazê-lo nas definições de Personalidade & Tom.");
      } catch (error) {
        showNotice(error.message, true);
      } finally {
        adoptButton.disabled = false;
      }
    });
  }
}

function setupStrategicAiReportButton() {
  const btnGenerate = $("#btn-generate-ai-report");
  const btnCopy = $("#btn-copy-ai-report");
  const btnRegen = $("#btn-regenerate-ai-report");
  const container = $("#ai-strategic-report-container");
  const body = $("#ai-report-body");
  if (!btnGenerate) return;

  async function generateReport() {
    btnGenerate.disabled = true;
    const span = btnGenerate.querySelector("span");
    const originalText = span ? span.textContent : btnGenerate.textContent;
    if (span) span.textContent = "A gerar relatório com IA...";
    else btnGenerate.textContent = "A gerar relatório com IA...";
    try {
      const res = await api("/api/reports/generate-ai-report", { method: "POST", body: JSON.stringify({}) });
      if (res.report) {
        body.innerHTML = "";
        const sections = res.report.split(/\n(?=#{1,3}\s)/);
        sections.forEach(sec => {
          const div = document.createElement("div");
          div.className = "strategic-report-section";
          const formattedHtml = sec
            .replace(/^###\s+(.+)$/gm, "<h4>$1</h4>")
            .replace(/^##\s+(.+)$/gm, "<h3>$1</h3>")
            .replace(/^#\s+(.+)$/gm, "<h2>$1</h2>")
            .replace(/\*\*(.+?)\*\*/g, "<strong>$1</strong>")
            .replace(/\n/g, "<br>");
          // SEC C6: Sanitização de relatório AI contra XSS e Prompt Injection exfiltration
          div.innerHTML = typeof DOMPurify !== "undefined" ? DOMPurify.sanitize(formattedHtml) : formattedHtml;
          body.append(div);
        });
        container.classList.remove("hidden");
        container.scrollIntoView({ behavior: "smooth", block: "start" });
      }
    } catch (err) {
      showNotice("Erro ao gerar relatório: " + err.message, true);
    } finally {
      btnGenerate.disabled = false;
      if (span) span.textContent = originalText;
      else btnGenerate.textContent = originalText;
    }
  }

  const newBtnGen = btnGenerate.cloneNode(true);
  btnGenerate.parentNode.replaceChild(newBtnGen, btnGenerate);
  newBtnGen.addEventListener("click", generateReport);

  if (btnRegen) {
    const newBtnRegen = btnRegen.cloneNode(true);
    btnRegen.parentNode.replaceChild(newBtnRegen, btnRegen);
    newBtnRegen.addEventListener("click", generateReport);
  }

  if (btnCopy) {
    const newBtnCopy = btnCopy.cloneNode(true);
    btnCopy.parentNode.replaceChild(newBtnCopy, btnCopy);
    newBtnCopy.addEventListener("click", () => {
      const text = body.innerText || body.textContent || "";
      navigator.clipboard.writeText(text).then(() => showNotice("Relatório copiado!"));
    });
  }
}

if ($("#add-variant")) {
  $("#add-variant").addEventListener("click", () => {
    if (!paywallCheck()) return;
    const vf = $("#variant-form");
    if (vf) vf.classList.remove("hidden");
  });
}
if ($("#cancel-variant")) {
  $("#cancel-variant").addEventListener("click", () => { const vf = $("#variant-form"); if (vf) vf.classList.add("hidden"); });
}
if ($("#variant-form")) {
  $("#variant-form").addEventListener("submit", async e => {
    e.preventDefault();
    if (!paywallCheck()) return;
    try {
      await api("/api/variants", { method: "POST", body: JSON.stringify(Object.fromEntries(new FormData(e.target))) });
      e.target.reset();
      e.target.classList.add("hidden");
      showNotice("Estilo guardado.");
      loadReports();
    } catch (err) {
      showNotice(err.message, true);
    }
  });
}

/* ========================================================================= */
/* ABA NEGÓCIO: CARDS EXPANSÍVEIS E GESTÃO DE MÚLTIPLOS ITENS POR CARD      */
/* ========================================================================= */

function compileItemsToContent(items, generalNote = "") {
  if (!items || !items.length) {
    return generalNote || "Sem itens cadastrados.";
  }
  const lines = items.map(it => {
    const parts = [it.name || "Item"];
    if (it.price) parts.push(`Preço: ${it.price}`);
    if (it.details) parts.push(`Detalhes: ${it.details}`);
    return "• " + parts.join(" | ");
  });
  if (generalNote) {
    lines.push(`\nNota geral: ${generalNote}`);
  }
  return lines.join("\n");
}

/* ────────────────────────────────────────────────────────────
   CÁLCULO DE PRECISÃO DA IA & INDUÇÃO DE CONHECIMENTO
   ─────────────────────────────────────────────────────────── */
function calculateKnowledgeReadiness() {
  const trainingTopics = infoCache.filter(x => x.kind === "treinamento");

  // Verifica quais dos 12 cards pré-gerados estão configurados
  const configuredPresets = PRESET_BUSINESS_CARDS.filter(preset => {
    const found = infoCache.find(x => x.kind === preset.kind);
    if (!found) return false;
    const items = found.metadata?.items || [];
    const note = found.metadata?.generalNote || "";
    const content = found.content || "";
    return items.length > 0 || note.trim().length > 0 || (content.trim().length > 0 && !content.startsWith("Lista de"));
  });

  // Outros cards personalizados
  const customCards = infoCache.filter(x => 
    x.kind !== "treinamento" && !PRESET_BUSINESS_CARDS.some(p => p.kind === x.kind)
  );

  // Contagem de palavras do treinamento
  let trainingWords = 0;
  trainingTopics.forEach(t => {
    const meta = t.metadata || {};
    const w = meta.word_count || (t.content ? t.content.split(/\s+/).filter(Boolean).length : 0);
    trainingWords += w;
  });

  // Readiness index based on configured cards and training content.
  let score = 15;
  score += Math.min(60, configuredPresets.length * 5); // até +60% com os 12 cards
  score += Math.min(15, customCards.length * 3);        // até +15% com cards customizados
  score += Math.min(15, trainingTopics.length * 5);     // até +15% com tópicos de treinamento
  if (trainingWords > 200) score += 5;
  if (trainingWords > 800) score += 5;
  score = Math.min(100, Math.max(15, score));

  let levelTag = "Base inicial";
  let levelDesc = "A base ainda tem poucas informações estruturadas. Adicione produtos, políticas e orientações para dar mais contexto às respostas do agente.";
  if (score >= 40 && score < 70) {
    levelTag = "Base em desenvolvimento";
    levelDesc = "Já existe um conjunto inicial de informações. Reveja os dados e complete as áreas importantes para a sua operação.";
  } else if (score >= 70 && score < 90) {
    levelTag = "Base bem estruturada";
    levelDesc = "A base contém várias informações do negócio. Mantenha os dados atualizados e reveja as respostas do agente.";
  } else if (score >= 90) {
    levelTag = "Base ampla";
    levelDesc = "A base reúne bastante conteúdo. Este índice mede apenas o preenchimento, não a precisão das respostas.";
  }

  const emptyPresets = PRESET_BUSINESS_CARDS.filter(p => !configuredPresets.some(cp => cp.kind === p.kind));

  return {
    score,
    levelTag,
    levelDesc,
    configuredPresetsCount: configuredPresets.length,
    totalPresetsCount: PRESET_BUSINESS_CARDS.length,
    trainingTopicsCount: trainingTopics.length,
    trainingWords,
    emptyPresets
  };
}

async function updateDashboardKnowledgeBanner() {
  if (!infoCache || !infoCache.length) {
    try {
      infoCache = (await api("/api/business-info") || []).filter(x => x.kind !== "subscription" && x.kind !== "assinatura" && !x.title.toLowerCase().startsWith("assinatura"));
    } catch (e) {
      infoCache = [];
    }
  }

  const stats = calculateKnowledgeReadiness();

  const fillEl = $("#dash-knowledge-fill");
  const pctEl = $("#dash-knowledge-percent-text");
  const statusEl = $("#dash-knowledge-status-text");
  const levelEl = $("#dash-knowledge-level-tag");
  const descEl = $("#dash-knowledge-desc");
  const pillsEl = $("#dash-missing-pills");

  if (fillEl) fillEl.style.width = `${stats.score}%`;
  if (pctEl) pctEl.textContent = `${stats.score}/100 Índice da base`;
  if (statusEl) statusEl.textContent = `Cards configurados: ${stats.configuredPresetsCount} / ${stats.totalPresetsCount} · Treinamentos: ${stats.trainingTopicsCount}`;
  if (levelEl) levelEl.textContent = stats.levelTag;
  if (descEl) descEl.innerHTML = stats.levelDesc;

  if (pillsEl) {
    pillsEl.innerHTML = "";
    if (stats.emptyPresets.length === 0) {
      pillsEl.innerHTML = '<span class="stat-pill" style="color:#059669;background:#d1fae5;">Todos os 12 cards preenchidos!</span>';
    } else {
      stats.emptyPresets.slice(0, 5).forEach(preset => {
        const btn = document.createElement("button");
        btn.type = "button";
        btn.className = "knowledge-pill-btn";
        btn.textContent = `+ ${preset.title}`;
        btn.onclick = async () => {
          await navigate("business");
          switchBusinessSubtab("cards");
          await openPresetCardDirectly(preset);
        };
        pillsEl.append(btn);
      });
      if (stats.emptyPresets.length > 5) {
        const moreSpan = document.createElement("span");
        moreSpan.className = "muted";
        moreSpan.style.fontSize = "11.5px";
        moreSpan.textContent = `+${stats.emptyPresets.length - 5} outros`;
        pillsEl.append(moreSpan);
      }
    }
  }

  // Hook botões do Dashboard
  const btnFill = $("#dash-btn-fill-cards");
  if (btnFill) {
    btnFill.onclick = async () => {
      await navigate("business");
      switchBusinessSubtab("cards");
    };
  }

  const btnTrain = $("#dash-btn-open-training");
  if (btnTrain) {
    btnTrain.onclick = async () => {
      await navigate("business");
      switchBusinessSubtab("training");
    };
  }

  const linkMsg = $("#link-go-business-from-msg");
  if (linkMsg) {
    linkMsg.onclick = async (e) => {
      e.preventDefault();
      await navigate("business");
    };
  }
}

function updateBusinessPageKnowledgeUI() {
  const stats = calculateKnowledgeReadiness();

  // Atualizar badges nas sub-abas
  const cardsBadge = $("#badge-cards-stat");
  if (cardsBadge) cardsBadge.textContent = `${stats.configuredPresetsCount} / ${stats.totalPresetsCount} preenchidos`;

  const trainBadge = $("#badge-training-stat");
  if (trainBadge) trainBadge.textContent = `${stats.trainingTopicsCount} ${stats.trainingTopicsCount === 1 ? 'tópico' : 'tópicos'}`;

  // Atualizar badge do stock
  try {
    const stockBadge = $("#badge-stock-stat");
    if (stockBadge) {
      const productosCard = infoCache.find(x => x.kind === "productos");
      const items = Array.isArray(productosCard?.metadata?.items) ? productosCard.metadata.items : [];
      stockBadge.textContent = `${items.length} ${items.length === 1 ? 'produto' : 'produtos'}`;
    }
  } catch (_) {}

  // Atualizar banner dentro de Negócios
  const fillEl = $("#business-ai-fill");
  const pctEl = $("#business-ai-pct");
  const titleEl = $("#business-ai-title");
  const descEl = $("#business-ai-desc");

  if (fillEl) fillEl.style.width = `${stats.score}%`;
  if (pctEl) pctEl.textContent = `${stats.score}/100 Índice da base`;
  if (titleEl) {
    titleEl.textContent = `Preenchimento da base: ${stats.score}/100 (${stats.levelTag})`;
  }
  if (descEl) {
    descEl.textContent = `Volume atual: ${stats.configuredPresetsCount} cards configurados e ${stats.trainingTopicsCount} tópicos (${stats.trainingWords} palavras de treino). Quanto mais dados detalhados inserir, mais certeira e humanizada será a resposta da IA.`;
  }
}

let stockDataCache = {};

function loadStockTab() {
  try {
    const productosCard = infoCache.find(x => x.kind === "productos");
    const items = Array.isArray(productosCard?.metadata?.items) ? productosCard.metadata.items : [];
    const tbody = $("#stock-table-body");
    const badge = $("#badge-stock-stat");
    if (badge) badge.textContent = `${items.length} ${items.length === 1 ? 'produto' : 'produtos'}`;

    // Carregar stock existente do cache local
    const saved = localStorage.getItem("drexier_stock_map");
    if (saved) {
      try { stockDataCache = JSON.parse(saved); } catch { stockDataCache = {}; }
    }

    let totalProducts = items.length;
    let availableCount = 0;
    let lowCount = 0;
    let outCount = 0;

    items.forEach((it, idx) => {
      const key = it.id || it.name || `item_${idx}`;
      if (stockDataCache[key] === undefined) {
        stockDataCache[key] = { inStock: true, qty: 10, variants: it.variants || "" };
      }
      const st = stockDataCache[key];
      const qty = parseInt(st.qty, 10) || 0;
      const isInStock = st.inStock !== false && qty > 0;
      if (!isInStock || qty === 0) {
        outCount++;
      } else if (qty <= 5) {
        lowCount++;
        availableCount++;
      } else {
        availableCount++;
      }
    });

    // Atualizar os 4 KPI cards de stock
    const kpiTotal = $("#stock-kpi-total");
    const kpiAvail = $("#stock-kpi-available");
    const kpiLow = $("#stock-kpi-low");
    const kpiOut = $("#stock-kpi-out");
    if (kpiTotal) kpiTotal.textContent = totalProducts;
    if (kpiAvail) kpiAvail.textContent = availableCount;
    if (kpiLow) kpiLow.textContent = lowCount;
    if (kpiOut) kpiOut.textContent = outCount;

    if (!tbody) return;
    tbody.innerHTML = "";

    if (!items.length) {
      const tr = document.createElement("tr");
      const td = document.createElement("td");
      td.colSpan = 7;
      td.style.padding = "24px 14px";
      td.style.textAlign = "center";
      td.style.color = "var(--text-tertiary)";
      td.innerHTML = 'Nenhum produto registado no inventário.<br><button type="button" class="btn primary small" id="btn-empty-add-stock" style="margin-top:10px;">+ Adicionar Primeiro Produto</button>';
      tr.appendChild(td);
      tbody.appendChild(tr);
      td.querySelector("#btn-empty-add-stock")?.addEventListener("click", () => openStockProductModal());
      return;
    }

    items.forEach((it, idx) => {
      const key = it.id || it.name || `item_${idx}`;
      const st = stockDataCache[key] || { inStock: true, qty: 10 };
      const qty = parseInt(st.qty, 10) || 0;
      const isInStock = st.inStock !== false && qty > 0;

      const tr = document.createElement("tr");

      // Coluna 1: Produto (Nome + Detalhes)
      const tdName = document.createElement("td");
      tdName.innerHTML = `<div style="font-weight:600; color:var(--text-primary);">${escapeHtml(it.name || "Produto sem nome")}</div>${it.details ? `<div style="font-size:12px; color:var(--text-tertiary); margin-top:2px;">${escapeHtml(it.details)}</div>` : ''}`;

      // Coluna 2: Preço
      const tdPrice = document.createElement("td");
      tdPrice.style.fontWeight = "600";
      tdPrice.textContent = it.price || "Sob consulta";

      // Coluna 3: Variantes (pills)
      const tdVariants = document.createElement("td");
      const variantsText = it.variants || st.variants || "";
      if (variantsText) {
        const vList = variantsText.split(",").map(v => v.trim()).filter(Boolean);
        const pillsHtml = vList.map(v => `<span class="badge" style="background:var(--surface-elevated); color:var(--text-secondary); margin:2px 4px 2px 0; font-size:11.5px; border:1px solid var(--border-subtle);">${escapeHtml(v)}</span>`).join("");
        tdVariants.innerHTML = pillsHtml || '<span class="muted">-</span>';
      } else {
        tdVariants.innerHTML = '<span class="muted" style="font-size:12px;">Padrão</span>';
      }

      // Coluna 4: Estado
      const tdStatus = document.createElement("td");
      if (!isInStock || qty === 0) {
        tdStatus.innerHTML = '<span class="badge" style="background:var(--color-error-bg); color:var(--color-error); font-weight:600;">Esgotado</span>';
      } else if (qty <= 5) {
        tdStatus.innerHTML = '<span class="badge" style="background:var(--color-warning-bg); color:var(--color-warning); font-weight:600;">Stock Baixo</span>';
      } else {
        tdStatus.innerHTML = '<span class="badge" style="background:var(--color-success-bg); color:var(--color-success); font-weight:600;">Disponível</span>';
      }

      // Coluna 5: Em Stock (Sim / Não)
      const tdInStock = document.createElement("td");
      const select = document.createElement("select");
      select.style.padding = "6px 8px";
      select.style.fontSize = "13px";
      const optYes = document.createElement("option");
      optYes.value = "yes";
      optYes.textContent = "Sim";
      const optNo = document.createElement("option");
      optNo.value = "no";
      optNo.textContent = "Não";
      select.value = isInStock ? "yes" : "no";
      select.onchange = () => {
        stockDataCache[key].inStock = select.value === "yes";
        try { localStorage.setItem("drexier_stock_map", JSON.stringify(stockDataCache)); } catch(_) {}
        loadStockTab();
      };
      select.append(optYes, optNo);
      tdInStock.appendChild(select);

      // Coluna 6: Quantidade
      const tdQty = document.createElement("td");
      const inputQty = document.createElement("input");
      inputQty.type = "number";
      inputQty.min = "0";
      inputQty.step = "1";
      inputQty.value = qty;
      inputQty.style.padding = "6px 8px";
      inputQty.style.width = "90px";
      inputQty.style.fontSize = "13px";
      inputQty.onchange = () => {
        const val = parseInt(inputQty.value || "0", 10) || 0;
        stockDataCache[key].qty = val;
        stockDataCache[key].inStock = val > 0;
        try { localStorage.setItem("drexier_stock_map", JSON.stringify(stockDataCache)); } catch(_) {}
        loadStockTab();
      };
      tdQty.appendChild(inputQty);

      // Coluna 7: Ações (Editar / Eliminar)
      const tdActions = document.createElement("td");
      const btnEdit = document.createElement("button");
      btnEdit.className = "btn xs outline";
      btnEdit.textContent = "Editar";
      btnEdit.title = "Editar informações e variantes";
      btnEdit.style.marginRight = "6px";
      btnEdit.onclick = () => openStockProductModal(idx);

      const btnDel = document.createElement("button");
      btnDel.className = "btn xs danger";
      btnDel.innerHTML = "&times;";
      btnDel.title = "Eliminar produto do stock";
      btnDel.onclick = async () => {
        if (!confirm(`Tem a certeza de que deseja eliminar "${it.name}" do stock?`)) return;
        items.splice(idx, 1);
        productosCard.metadata = productosCard.metadata || {};
        productosCard.metadata.items = items;
        productosCard.content = compileItemsToContent(items, productosCard.metadata.generalNote || "");
        delete stockDataCache[key];
        try { localStorage.setItem("drexier_stock_map", JSON.stringify(stockDataCache)); } catch(_) {}
        try {
          await api(`/api/business-info/${productosCard.id}`, {
            method: "PUT",
            body: JSON.stringify({
              kind: productosCard.kind,
              title: productosCard.title,
              content: productosCard.content,
              metadata: productosCard.metadata
            })
          });
          showNotice("Produto removido do inventário.");
          loadStockTab();
          renderCardsFromCache();
        } catch (err) {
          showNotice(err.message, true);
        }
      };

      tdActions.append(btnEdit, btnDel);
      tr.append(tdName, tdPrice, tdVariants, tdStatus, tdInStock, tdQty, tdActions);
      tbody.appendChild(tr);
    });
  } catch (e) {
    showNotice("Erro ao carregar stock: " + e.message, true);
  }
}

function openStockProductModal(editIndex = null) {
  if (!paywallCheck()) return;
  const modal = $("#stock-product-modal");
  if (!modal) return;
  const productosCard = infoCache.find(x => x.kind === "productos");
  const items = Array.isArray(productosCard?.metadata?.items) ? productosCard.metadata.items : [];

  const titleEl = $("#stock-modal-title");
  const idxInput = $("#stock-item-index");
  const nameInput = $("#stock-item-name");
  const priceInput = $("#stock-item-price");
  const qtyInput = $("#stock-item-qty");
  const variantsInput = $("#stock-item-variants");
  const detailsInput = $("#stock-item-details");

  if (editIndex !== null && items[editIndex]) {
    const it = items[editIndex];
    const key = it.id || it.name || `item_${editIndex}`;
    const st = stockDataCache[key] || { qty: 10 };
    if (titleEl) titleEl.textContent = "Editar Produto no Stock";
    if (idxInput) idxInput.value = String(editIndex);
    if (nameInput) nameInput.value = it.name || "";
    if (priceInput) priceInput.value = it.price || "";
    if (qtyInput) qtyInput.value = st.qty ?? 10;
    if (variantsInput) variantsInput.value = it.variants || st.variants || "";
    if (detailsInput) detailsInput.value = it.details || "";
  } else {
    if (titleEl) titleEl.textContent = "Adicionar Produto ao Stock";
    if (idxInput) idxInput.value = "";
    if (nameInput) nameInput.value = "";
    if (priceInput) priceInput.value = "";
    if (qtyInput) qtyInput.value = "10";
    if (variantsInput) variantsInput.value = "";
    if (detailsInput) detailsInput.value = "";
  }

  modal.classList.remove("hidden");
  nameInput?.focus();
}

function closeStockProductModal() {
  const modal = $("#stock-product-modal");
  if (modal) modal.classList.add("hidden");
}

$("#close-stock-modal")?.addEventListener("click", closeStockProductModal);
$("#btn-cancel-stock-modal")?.addEventListener("click", closeStockProductModal);
$("#stock-product-modal")?.addEventListener("click", (e) => {
  if (e.target === $("#stock-product-modal")) closeStockProductModal();
});
$("#btn-add-stock-product")?.addEventListener("click", () => openStockProductModal());

$("#stock-product-form")?.addEventListener("submit", async (e) => {
  e.preventDefault();
  if (!paywallCheck()) return;

  const idxVal = $("#stock-item-index")?.value;
  const name = $("#stock-item-name")?.value.trim() || "";
  const price = $("#stock-item-price")?.value.trim() || "";
  const qty = parseInt($("#stock-item-qty")?.value || "0", 10) || 0;
  const variants = $("#stock-item-variants")?.value.trim() || "";
  const details = $("#stock-item-details")?.value.trim() || "";

  if (!name) {
    showNotice("Preencha o nome do produto.", true);
    return;
  }

  let productosCard = infoCache.find(x => x.kind === "productos");
  if (!productosCard) {
    try {
      productosCard = await api("/api/business-info", {
        method: "POST",
        body: JSON.stringify({
          kind: "productos",
          title: "Produtos e Preços",
          content: "Lista de Produtos e Preços",
          metadata: { items: [], generalNote: "" }
        })
      });
      infoCache.push(productosCard);
    } catch (err) {
      showNotice(err.message, true);
      return;
    }
  }

  const meta = productosCard.metadata || {};
  const items = Array.isArray(meta.items) ? [...meta.items] : [];

  const isEdit = idxVal !== "" && idxVal !== null && idxVal !== undefined;
  const targetIdx = isEdit ? parseInt(idxVal, 10) : null;

  const itemObj = {
    id: (isEdit && items[targetIdx]?.id) ? items[targetIdx].id : Date.now().toString(),
    name,
    price,
    variants,
    details
  };

  if (isEdit && items[targetIdx]) {
    items[targetIdx] = itemObj;
  } else {
    items.push(itemObj);
  }

  meta.items = items;
  productosCard.metadata = meta;
  productosCard.content = compileItemsToContent(items, meta.generalNote || "");

  // Atualizar cache de stock
  const key = itemObj.id || itemObj.name;
  stockDataCache[key] = {
    inStock: qty > 0,
    qty: qty,
    variants: variants
  };
  try { localStorage.setItem("drexier_stock_map", JSON.stringify(stockDataCache)); } catch(_) {}

  closeStockProductModal();
  loadStockTab();
  renderCardsFromCache();

  try {
    await api(`/api/business-info/${productosCard.id}`, {
      method: "PUT",
      body: JSON.stringify({
        kind: productosCard.kind,
        title: productosCard.title,
        content: productosCard.content,
        metadata: productosCard.metadata
      })
    });
    showNotice(isEdit ? "Produto atualizado no stock com sucesso." : "Novo produto adicionado ao stock com sucesso!");
  } catch (err) {
    showNotice(err.message, true);
  }
});


$("#btn-refresh-stock")?.addEventListener("click", () => loadStockTab());
$("#btn-save-stock")?.addEventListener("click", () => {
  try {
    localStorage.setItem("drexier_stock_map", JSON.stringify(stockDataCache));
    showNotice("Stock guardado com sucesso. A IA irá apenas informar se tem ou não o produto.");
  } catch (e) {
    showNotice("Erro ao guardar stock.", true);
  }
});

function switchBusinessSubtab(subtab) {
  currentBusinessSubtab = subtab;
  $$(".business-subtab").forEach(b => {
    b.classList.toggle("active", b.dataset.subtab === subtab);
  });
  $("#subview-cards")?.classList.toggle("hidden", subtab !== "cards");
  $("#subview-stock")?.classList.toggle("hidden", subtab !== "stock");
  $("#subview-training")?.classList.toggle("hidden", subtab !== "training");
  if (subtab === "stock") {
    loadStockTab();
  }
}

function renderBusinessCardItemsHtml(it, editingIndex = null) {
  const meta = it.metadata || {};
  const items = Array.isArray(meta.items) ? meta.items : [];
  const kindTitle = kindNames[it.kind] || it.kind;
  const editItem = (editingIndex !== null && items[editingIndex]) ? items[editingIndex] : null;

  let itemsHtml = "";
  if (!items.length) {
    itemsHtml = `
      <div class="item-entry-empty">
        Nenhum item adicionado a este card ainda.<br>
        <span class="muted">Adicione todos os detalhes, produtos, valores ou regras abaixo para que a IA utilize nas respostas aos clientes.</span>
      </div>
    `;
  } else {
    itemsHtml = `<div class="items-list">` + items.map((item, idx) => `
      <div class="item-entry ${editingIndex === idx ? 'editing' : ''}">
        <div class="item-entry-index">${idx + 1}</div>
        <div class="item-entry-info">
          <div class="item-entry-title">
            <span>${escapeHtml(item.name || "Item")}</span>
            ${item.price ? `<span class="item-entry-price">${escapeHtml(item.price)}</span>` : ""}
          </div>
          ${item.details ? `<p class="item-entry-desc">${escapeHtml(item.details)}</p>` : ""}
        </div>
        <div class="item-entry-actions">
          <button class="btn xs ghost edit-item-action" data-idx="${idx}">Editar</button>
          <button class="btn xs danger delete-item-action" data-idx="${idx}">&times;</button>
        </div>
      </div>
    `).join("") + `</div>`;
  }

  // Obter placeholders específicos do preset se existirem
  const preset = PRESET_BUSINESS_CARDS.find(p => p.kind === it.kind);
  const namePlaceholder = preset ? preset.placeholders.name : "Ex: Nome ou Título";
  const pricePlaceholder = preset ? preset.placeholders.price : "Ex: Preço, Valor ou Horário";
  const detailsPlaceholder = preset ? preset.placeholders.details : "Ex: Detalhes, regras ou condições adicionais";

  return `
    <div class="expanded-header">
      <div class="expanded-header-left">
        <div class="expanded-header-kbadge"><span class="expanded-header-kbadge-dot"></span>${kindTitle}</div>
        <h2 class="expanded-header-title" id="expanded-modal-title">${escapeHtml(it.title)}</h2>
        <p class="expanded-header-subtitle">${items.length} ${items.length === 1 ? 'item cadastrado' : 'itens cadastrados'}</p>
      </div>
      <button class="expanded-close" id="modal-close-btn" title="Fechar">&times;</button>
    </div>
    <div class="expanded-body">
      <div class="modal-section">
        <div class="modal-section-label">Itens do card</div>
        <div class="modal-items-count"><span class="modal-items-count-num">${items.length}</span> itens neste card</div>
        ${itemsHtml}
      </div>

      <div class="item-inline-builder">
        <div class="item-builder-title">
          ${editItem ? "Editar item" : "+ Adicionar novo item"}
          ${!editItem ? `<span class="item-builder-badge">NOVO</span>` : ""}
        </div>
        <div class="item-builder-grid">
          <div class="item-builder-label">Nome / Título<input id="builder-name" placeholder="${namePlaceholder}" value="${editItem ? escapeHtml(editItem.name || '') : ''}"></div>
          <div class="item-builder-label">Preço / Valor / Horário<input id="builder-price" placeholder="${pricePlaceholder}" value="${editItem ? escapeHtml(editItem.price || '') : ''}"></div>
        </div>
        <div class="item-builder-label">Detalhes adicionais (opcional)<input id="builder-details" placeholder="${detailsPlaceholder}" value="${editItem ? escapeHtml(editItem.details || '') : ''}"></div>
        <div class="actions" style="margin-top:8px">
          <button class="btn primary small" id="builder-save-btn">${editItem ? "Guardar alterações" : "Adicionar ao card"}</button>
          ${editItem ? `<button class="btn ghost small" id="builder-cancel-btn">Cancelar</button>` : ""}
        </div>
      </div>

      <div class="modal-section">
        <div class="modal-section-label">Definições do card</div>
        <div class="modal-card-settings">
          <div class="modal-card-settings-label">Título do Card<input id="card-title-field" value="${escapeHtml(it.title)}"></div>
          <div class="modal-card-settings-label">Observações gerais ou políticas<textarea id="card-general-notes" rows="2" placeholder="Ex: Regras gerais de entrega, exceções ou notas da loja...">${escapeHtml(meta.generalNote || '')}</textarea></div>
        </div>
      </div>
    </div>
    <div class="expanded-footer">
      <button class="btn outline small danger" id="delete-entire-card-btn">Eliminar card</button>
      <button class="btn primary" id="modal-done-btn">Concluído</button>
    </div>
  `;
}

async function openPresetCardDirectly(preset) {
  if (!paywallCheck()) return;
  let existing = infoCache.find(x => x.kind === preset.kind);
  if (!existing) {
    try {
      existing = await api("/api/business-info", {
        method: "POST",
        body: JSON.stringify({
          kind: preset.kind,
          title: preset.title,
          content: `Lista de ${preset.title}`,
          metadata: { items: [], generalNote: "" }
        })
      });
      infoCache.push(existing);
      renderCardsFromCache();
    } catch (err) {
      showNotice(err.message, true);
      return;
    }
  }
  openExpandBusinessCard(existing.id);
}

function openExpandBusinessCard(cardId, editingIdx = null) {
  const it = infoCache.find(x => x.id === cardId);
  if (!it) return;
  currentExpandedCardId = cardId;
  currentEditingItemIndex = editingIdx;

  const html = renderBusinessCardItemsHtml(it, editingIdx);
  openModal(html);

  // Vincular eventos dentro do card expandido
  $("#modal-close-btn").onclick = requestModalClose;
  $("#modal-done-btn").onclick = async () => {
    if (!paywallCheck()) return;
    if (await saveCardGeneralData(cardId)) closeModal();
  };

  // Botão Adicionar / Atualizar item (Atualização Instantânea na UI)
  $("#builder-save-btn").onclick = async () => {
    if (!paywallCheck()) return;
    const nameEl = $("#builder-name");
    const priceEl = $("#builder-price");
    const detailsEl = $("#builder-details");
    const notesEl = $("#card-general-notes");
    const titleEl = $("#card-title-field");

    const name = nameEl?.value.trim() || "";
    const price = priceEl?.value.trim() || "";
    const details = detailsEl?.value.trim() || "";

    if (!name) {
      alert(getGenericErrorMessage());
      nameEl?.focus();
      return;
    }

    const saveBtn = $("#builder-save-btn");
    const originalLabel = saveBtn?.textContent || "Adicionar ao card";
    if (saveBtn) {
      saveBtn.disabled = true;
      saveBtn.textContent = "A guardar...";
    }

    const meta = it.metadata || {};
    const items = Array.isArray(meta.items) ? [...meta.items] : [];

    if (editingIdx !== null && items[editingIdx]) {
      items[editingIdx] = { ...items[editingIdx], name, price, details };
    } else {
      items.push({ id: Date.now().toString(), name, price, details });
    }

    const updatedMetadata = {
      ...meta,
      items,
      generalNote: notesEl ? notesEl.value.trim() : (meta.generalNote || "")
    };
    const payload = {
      kind: it.kind,
      title: titleEl?.value.trim() || it.title,
      content: compileItemsToContent(items, updatedMetadata.generalNote),
      metadata: updatedMetadata
    };

    try {
      const saved = await api(`/api/business-info/${cardId}`, {
        method: "PUT",
        body: JSON.stringify(payload)
      });
      Object.assign(it, saved);
      openExpandBusinessCard(cardId, null);
      renderCardsFromCache();
    } catch (err) {
      showNotice(err.message, true);
      if (saveBtn) {
        saveBtn.disabled = false;
        saveBtn.textContent = originalLabel;
      }
    }
  };

  if ($("#builder-cancel-btn")) {
    $("#builder-cancel-btn").onclick = () => openExpandBusinessCard(cardId, null);
  }

  // Ações de Editar e Eliminar itens
  $$(".edit-item-action").forEach(btn => {
    btn.onclick = () => {
      const idx = parseInt(btn.dataset.idx, 10);
      openExpandBusinessCard(cardId, idx);
    };
  });

  $$(".delete-item-action").forEach(btn => {
    btn.onclick = async () => {
      if (!paywallCheck()) return;
      const idx = parseInt(btn.dataset.idx, 10);
      const meta = it.metadata || {};
      const items = Array.isArray(meta.items) ? [...meta.items] : [];
      items.splice(idx, 1);
      const updatedMetadata = {
        ...meta,
        items,
        generalNote: $("#card-general-notes")?.value.trim() ?? (meta.generalNote || "")
      };

      try {
        const saved = await api(`/api/business-info/${cardId}`, {
          method: "PUT",
          body: JSON.stringify({
            kind: it.kind,
            title: it.title,
            content: compileItemsToContent(items, updatedMetadata.generalNote),
            metadata: updatedMetadata
          })
        });
        Object.assign(it, saved);
        openExpandBusinessCard(cardId, null);
        renderCardsFromCache();
      } catch (err) {
        showNotice(err.message, true);
      }
    };
  });

  // Eliminar card inteiro
  $("#delete-entire-card-btn").onclick = async () => {
    if (!paywallCheck()) return;
    if (!confirm(`Tem a certeza de que deseja eliminar o card "${it.title}" e todos os seus itens?`)) return;
    try {
      await api(`/api/business-info/${cardId}`, { method: "DELETE" });
      const idx = infoCache.findIndex(x => x.id === cardId);
      if (idx !== -1) infoCache.splice(idx, 1);
      showNotice("Card eliminado.");
      closeModal();
      renderCardsFromCache();
    } catch (err) {
      showNotice(err.message, true);
    }
  };
}

async function saveCardGeneralData(cardId) {
  if (!paywallCheck()) return false;
  const it = infoCache.find(x => x.id === cardId);
  if (!it) return false;
  const newTitle = $("#card-title-field")?.value.trim() || it.title;
  const newNotes = $("#card-general-notes")?.value.trim() ?? "";
  const meta = it.metadata || {};
  let items = Array.isArray(meta.items) ? [...meta.items] : [];

  // RECUPERAÇÃO AUTOMÁTICA: Se o usuário preencheu nome/preço/detalhes no formulário e clicou Concluído ou fechou, salva o item!
  const bName = $("#builder-name")?.value.trim();
  const bPrice = $("#builder-price")?.value.trim() || "";
  const bDetails = $("#builder-details")?.value.trim() || "";

  if (bName) {
    if (currentEditingItemIndex !== null && items[currentEditingItemIndex]) {
      items[currentEditingItemIndex] = { ...items[currentEditingItemIndex], name: bName, price: bPrice, details: bDetails };
    } else {
      items.push({ id: Date.now().toString(), name: bName, price: bPrice, details: bDetails });
    }
    currentEditingItemIndex = null;
  }

  const updatedMetadata = { ...meta, items, generalNote: newNotes };

  try {
    const saved = await api(`/api/business-info/${cardId}`, {
      method: "PUT",
      body: JSON.stringify({
        kind: it.kind,
        title: newTitle,
        content: compileItemsToContent(items, newNotes),
        metadata: updatedMetadata
      })
    });
    Object.assign(it, saved);
    currentEditingItemIndex = null;
    renderCardsFromCache();
    return true;
  } catch (err) {
    showNotice(err.message, true);
    return false;
  }
}

function renderCardsFromCache() {
  updateBusinessPageKnowledgeUI();
  updateDashboardKnowledgeBanner();

  const list = $("#info-list");
  if (!list) return;

  const fragment = document.createDocumentFragment();

  // 1. Renderiza os 12 cards pré-elaborados
  PRESET_BUSINESS_CARDS.forEach(preset => {
    const savedCard = infoCache.find(x => x.kind === preset.kind);
    const meta = savedCard?.metadata || {};
    const items = Array.isArray(meta.items) ? meta.items : [];
    const hasContent = items.length > 0 || (meta.generalNote && meta.generalNote.trim()) || (savedCard?.content && !savedCard.content.startsWith("Lista de") && savedCard.content.trim().length > 0);

    const card = document.createElement("article");
    card.className = hasContent ? "info-card is-preset-configured clickable-card" : "info-card is-preset-empty clickable-card";
    card.tabIndex = 0;
    card.setAttribute("role", "button");
    card.setAttribute("aria-label", `${hasContent ? "Gerir" : "Preencher"} ${savedCard ? savedCard.title : preset.title}`);

    const stripe = document.createElement("div");
    stripe.className = "info-card-stripe";

    const body = document.createElement("div");
    body.className = "info-card-body";

    const top = document.createElement("div");
    top.className = "info-card-top";

    const kindBadge = document.createElement("div");
    kindBadge.className = "card-kind-badge";
    const icon = document.createElement("span");
    icon.className = "card-kind-icon";
    icon.innerHTML = kindIcons[preset.kind] || kindIcons.personalizado;
    kindBadge.append(icon, document.createTextNode(preset.category));

    const chevron = document.createElement("span");
    chevron.className = "card-chevron";
    chevron.textContent = "›";

    top.append(kindBadge, chevron);

    const h = document.createElement("h3");
    h.className = "info-card-title";
    h.textContent = savedCard ? savedCard.title : preset.title;

    const preview = document.createElement("div");
    preview.className = "info-card-preview";

    if (hasContent) {
      const count = document.createElement("div");
      count.className = "info-card-count";
      count.textContent = `${items.length} ${items.length === 1 ? "item cadastrado" : "itens cadastrados"}`;

      const chips = document.createElement("div");
      chips.className = "preview-chips";
      items.slice(0, 3).forEach(item => {
        const chip = document.createElement("span");
        chip.className = "preview-chip";
        const name = document.createElement("span");
        name.className = "preview-chip-name";
        name.textContent = item.name || "Item";
        chip.append(name);
        if (item.price) {
          const price = document.createElement("span");
          price.className = "preview-chip-price";
          price.textContent = item.price;
          chip.append(price);
        }
        chips.append(chip);
      });
      if (items.length > 3) {
        const more = document.createElement("span");
        more.className = "preview-chip-more";
        more.textContent = `+${items.length - 3} mais`;
        chips.append(more);
      }
      preview.append(count, chips);
    } else {
      const tag = document.createElement("span");
      tag.className = "preset-empty-tag";
      tag.textContent = "Ainda não preenchido";

      const desc = document.createElement("p");
      desc.className = "preset-guide-text";
      desc.textContent = preset.description;

      preview.append(tag, desc);
    }

    body.append(top, h, preview);
    card.onkeydown = (event) => {
      if (event.key === "Enter" || event.key === " ") {
        event.preventDefault();
        openPresetCardDirectly(preset);
      }
    };

    const footer = document.createElement("div");
    footer.className = "info-card-footer";
    const cta = document.createElement("span");
    cta.className = hasContent ? "info-card-cta" : "info-card-cta preset-cta-empty";
    cta.textContent = hasContent ? "Gerir itens" : "+ Preencher card";
    const arrow = document.createElement("span");
    arrow.className = "info-card-arrow";
    arrow.textContent = "→";
    footer.append(cta, arrow);

    card.append(stripe, body, footer);
    card.onclick = () => openPresetCardDirectly(preset);
    fragment.append(card);
  });

  // 2. Renderiza cards personalizados adicionais criados pelo utilizador
  const customCards = infoCache.filter(x =>
    x.kind !== "treinamento" && !PRESET_BUSINESS_CARDS.some(p => p.kind === x.kind)
  );
  customCards.forEach(it => {
    const meta = it.metadata || {};
    const items = Array.isArray(meta.items) ? meta.items : [];

    const card = document.createElement("article");
    card.className = "info-card clickable-card";
    card.tabIndex = 0;
    card.setAttribute("role", "button");
    card.setAttribute("aria-label", `Gerir ${it.title}`);

    const stripe = document.createElement("div");
    stripe.className = "info-card-stripe";

    const body = document.createElement("div");
    body.className = "info-card-body";

    const top = document.createElement("div");
    top.className = "info-card-top";

    const kindBadge = document.createElement("div");
    kindBadge.className = "card-kind-badge";
    const icon = document.createElement("span");
    icon.className = "card-kind-icon";
    icon.innerHTML = kindIcons[it.kind] || kindIcons[it.icon] || kindIcons.personalizado;
    kindBadge.append(icon, document.createTextNode(kindNames[it.kind] || it.kind));

    const chevron = document.createElement("span");
    chevron.className = "card-chevron";
    chevron.textContent = "›";
    top.append(kindBadge, chevron);

    const h = document.createElement("h3");
    h.className = "info-card-title";
    h.textContent = it.title;

    const preview = document.createElement("div");
    preview.className = "info-card-preview";
    const count = document.createElement("div");
    count.className = "info-card-count";
    count.textContent = `${items.length} ${items.length === 1 ? "item cadastrado" : "itens cadastrados"}`;
    preview.append(count);

    body.append(top, h, preview);
    card.onkeydown = (event) => {
      if (event.key === "Enter" || event.key === " ") {
        event.preventDefault();
        openExpandBusinessCard(it.id);
      }
    };

    const footer = document.createElement("div");
    footer.className = "info-card-footer";
    const cta = document.createElement("span");
    cta.className = "info-card-cta";
    cta.textContent = "Gerir card";
    const arrow = document.createElement("span");
    arrow.className = "info-card-arrow";
    arrow.textContent = "→";
    footer.append(cta, arrow);

    card.append(stripe, body, footer);
    card.onclick = () => openExpandBusinessCard(it.id);
    fragment.append(card);
  });

  list.innerHTML = "";
  list.className = "card-grid";
  list.append(fragment);

  // Renderizar Sub-aba de Treinamento
  renderTrainingTopics();
}

async function loadInfo() {
  const requestSequence = ++businessInfoLoadSequence;
  const revision = businessInfoRevision;
  const rows = await api("/api/business-info", { cache: "no-store" }) || [];
  if (requestSequence !== businessInfoLoadSequence || revision !== businessInfoRevision) return;
  infoCache = rows.filter(x => x.kind !== "subscription" && x.kind !== "assinatura" && !x.title.toLowerCase().startsWith("assinatura"));
  renderCardsFromCache();
}

/* ────────────────────────────────────────────────────────────
   SUB-ABA DE TREINAMENTOS & DOCUMENTOS
   ─────────────────────────────────────────────────────────── */
function updateTrainingMeter() {
  const content = $("#training-content-input")?.value || "";
  const words = content.trim().split(/\s+/).filter(Boolean).length;
  const chars = content.length;

  const wordsEl = $("#training-words-count");
  const charsEl = $("#training-chars-count");
  const statusEl = $("#training-gauge-status");
  const descEl = $("#training-gauge-desc");

  if (wordsEl) wordsEl.textContent = `${words} palavras`;
  if (charsEl) charsEl.textContent = `${chars} caracteres`;

  if (statusEl && descEl) {
    if (words === 0) {
      statusEl.className = "gauge-pill gauge-empty";
      statusEl.textContent = "Sem texto";
      descEl.textContent = "Adicione as informações necessárias sobre este tópico";
    } else if (words < 60) {
      statusEl.className = "gauge-pill gauge-low";
      statusEl.textContent = "Volume Básico";
      descEl.textContent = "Inclua detalhes importantes, condições e exemplos";
    } else if (words < 200) {
      statusEl.className = "gauge-pill gauge-mid";
      statusEl.textContent = "Volume Médio";
      descEl.textContent = "Bom começo. Considere incluir exceções e perguntas frequentes";
    } else if (words < 600) {
      statusEl.className = "gauge-pill gauge-good";
      statusEl.textContent = "Bom Volume";
      descEl.textContent = "Revise se as regras e os exemplos estão completos e atualizados";
    } else {
      statusEl.className = "gauge-pill gauge-epic";
      statusEl.textContent = "Texto extenso";
      descEl.textContent = "Considere dividir o conteúdo em tópicos para facilitar a revisão";
    }
  }
}

function resetTrainingForm() {
  const form = $("#training-form");
  if (form) form.reset();
  $("#training-edit-id").value = "";
  $("#training-is-topic-checkbox").checked = true;
  currentUploadedFile = "";
  const notice = $("#training-file-notice");
  if (notice) notice.classList.add("hidden");
  updateTrainingMeter();
  const btnSave = $("#btn-save-training");
  if (btnSave) btnSave.textContent = "Guardar Tópico de Treinamento";
}

function editTrainingTopic(topic) {
  switchBusinessSubtab("training");
  $("#training-edit-id").value = topic.id;
  $("#training-title-input").value = topic.title;
  $("#training-content-input").value = topic.content || "";
  const meta = topic.metadata || {};
  $("#training-is-topic-checkbox").checked = meta.is_isolated_topic !== false;
  currentUploadedFile = meta.filename || "";

  const notice = $("#training-file-notice");
  if (meta.filename && notice) {
    notice.className = "upload-feedback success";
    notice.textContent = `Documento vinculado: ${meta.filename}`;
    notice.classList.remove("hidden");
  } else if (notice) {
    notice.classList.add("hidden");
  }

  updateTrainingMeter();
  const btnSave = $("#btn-save-training");
  if (btnSave) btnSave.textContent = "Atualizar Tópico de Treinamento";
  $("#training-form").scrollIntoView({ behavior: "smooth" });
}

async function handleTrainingFileUpload(file) {
  if (!file) return;
  const uploadControl = $("#btn-trigger-file-picker") || $("#training-drop-zone");
  beginControlProcessing(uploadControl);
  const notice = $("#training-file-notice");
  if (notice) {
    notice.className = "upload-feedback";
    notice.textContent = `A carregar e extrair texto de "${file.name}"...`;
    notice.classList.remove("hidden");
  }

  const formData = new FormData();
  formData.append("file", file);

  try {
    const res = await trackControlRequest(fetch("/api/business-info/upload-document", {
      method: "POST",
      headers: authHeaders(false),
      body: formData
    }), uploadControl);
    if (!res.ok) {
      const err = await res.json().catch(() => ({ detail: "Erro ao carregar documento." }));
      throw new Error(err.detail || "Erro ao carregar documento.");
    }
    const data = await res.json();
    currentUploadedFile = data.filename;

    if (!$("#training-title-input").value.trim()) {
      $("#training-title-input").value = data.suggested_title;
    }
    const existing = $("#training-content-input").value.trim();
    $("#training-content-input").value = existing ? `${existing}\n\n${data.text}` : data.text;
    updateTrainingMeter();

    if (notice) {
      notice.className = "upload-feedback success";
      notice.textContent = `Documento "${data.filename}" extraído com sucesso! (${data.word_count} palavras adicionadas).`;
    }
    showNotice(`Documento "${data.filename}" carregado com sucesso.`);
  } catch (err) {
    if (notice) {
      notice.className = "upload-feedback error";
      notice.textContent = getGenericErrorMessage();
    }
    showNotice(err.message, true);
  } finally {
    const state = uploadControl ? controlProcessingStates.get(uploadControl) : null;
    if (state) finishControlProcessing(uploadControl, state);
  }
}

function renderTrainingTopics() {
  const container = $("#training-topics-list");
  if (!container) return;
  const topics = infoCache.filter(x => x.kind === "treinamento");

  if (!topics.length) {
    container.className = "training-list empty";
    container.textContent = "Ainda não cadastrou tópicos de treinamento. Use o formulário acima para escrever ou transferir o seu primeiro regulamento!";
    return;
  }

  container.className = "training-list";
  container.innerHTML = "";

  topics.forEach(t => {
    const meta = t.metadata || {};
    const words = meta.word_count || (t.content ? t.content.split(/\s+/).filter(Boolean).length : 0);
    const isIsolated = meta.is_isolated_topic !== false;

    const card = document.createElement("div");
    card.className = "training-topic-card";

    const header = document.createElement("div");
    header.className = "training-topic-header";

    const badges = document.createElement("div");
    badges.className = "training-topic-badges";

    const tagBadge = document.createElement("span");
    tagBadge.className = "topic-tag-badge";
    tagBadge.textContent = isIsolated ? "Tópico Isolado" : "Conhecimento Geral";
    badges.append(tagBadge);

    if (meta.filename) {
      const fileBadge = document.createElement("span");
      fileBadge.className = "topic-file-badge";
      fileBadge.textContent = `Ficheiro: ${meta.filename}`;
      badges.append(fileBadge);
    }

    const wordsTag = document.createElement("span");
    wordsTag.className = "stat-pill";
    wordsTag.textContent = `${words} palavras`;
    badges.append(wordsTag);

    header.append(badges);

    const title = document.createElement("h4");
    title.className = "training-topic-title";
    title.textContent = t.title;

    const preview = document.createElement("p");
    preview.className = "training-topic-preview";
    preview.textContent = t.content || "Sem conteúdo de texto.";

    const footer = document.createElement("div");
    footer.className = "training-topic-footer";

    const updated = document.createElement("span");
    const dateStr = t.updated_at ? new Date(t.updated_at).toLocaleDateString("pt-PT") : "Recentemente";
    updated.textContent = `Atualizado: ${dateStr}`;

    const actions = document.createElement("div");
    actions.className = "training-topic-actions";

    const btnEdit = document.createElement("button");
    btnEdit.className = "btn xs outline";
    btnEdit.textContent = "Editar";
    btnEdit.onclick = () => editTrainingTopic(t);

    const btnDel = document.createElement("button");
    btnDel.className = "btn xs danger";
    btnDel.textContent = "Eliminar";
    btnDel.onclick = async () => {
      if (!paywallCheck()) return;
      if (!confirm(`Eliminar o tópico de treinamento "${t.title}"?`)) return;
      try {
        await api(`/api/business-info/${t.id}`, { method: "DELETE" });
        showNotice("Tópico de treinamento eliminado.");
        await loadInfo();
      } catch (err) {
        showNotice(err.message, true);
      }
    };

    actions.append(btnEdit, btnDel);
    footer.append(updated, actions);

    card.append(header, title, preview, footer);
    container.append(card);
  });
}

// Sub-abas de negócio
$$(".business-subtab").forEach(b => b.addEventListener("click", () => {
  if (!hasActiveSub && b.dataset.subtab !== "cards") {
    openPaywallModal();
    return;
  }
  if (b.hasAttribute("data-paywall-locked") && !hasActiveSub) {
    openPaywallModal();
    return;
  }
  switchBusinessSubtab(b.dataset.subtab);
}));

// Eventos do formulário de treinamento
$("#training-content-input")?.addEventListener("input", updateTrainingMeter);
$("#btn-cancel-training")?.addEventListener("click", resetTrainingForm);
$("#btn-toggle-training-form")?.addEventListener("click", () => {
  switchBusinessSubtab("training");
  $("#training-title-input")?.focus();
});

// Upload de ficheiros de treino
$("#btn-trigger-file-picker")?.addEventListener("click", () => {
  if (!paywallCheck()) return;
  $("#training-file-picker")?.click();
});
$("#training-drop-zone")?.addEventListener("click", e => {
  if (e.target.id !== "btn-trigger-file-picker") {
    if (!paywallCheck()) return;
    $("#training-file-picker")?.click();
  }
});
$("#training-file-picker")?.addEventListener("change", e => {
  if (!paywallCheck()) return;
  if (e.target.files?.[0]) handleTrainingFileUpload(e.target.files[0]);
});

$("#training-drop-zone")?.addEventListener("dragover", e => {
  e.preventDefault();
  $("#training-drop-zone").classList.add("dragover");
});
$("#training-drop-zone")?.addEventListener("dragleave", () => {
  $("#training-drop-zone")?.classList.remove("dragover");
});
$("#training-drop-zone")?.addEventListener("drop", e => {
  e.preventDefault();
  $("#training-drop-zone")?.classList.remove("dragover");
  if (e.dataTransfer.files?.[0]) {
    handleTrainingFileUpload(e.dataTransfer.files[0]);
  }
});

// Envio do formulário de treino
$("#training-form")?.addEventListener("submit", async e => {
  e.preventDefault();
  if (!paywallCheck()) return;
  const editId = $("#training-edit-id").value;
  const title = $("#training-title-input").value.trim();
  const content = $("#training-content-input").value.trim();
  const isTopic = $("#training-is-topic-checkbox").checked;

  if (!title || !content) {
    showNotice("Por favor preencha o título e o conteúdo do treinamento.", true);
    return;
  }

  const wordsCount = content.split(/\s+/).filter(Boolean).length;
  const payload = {
    kind: "treinamento",
    title: title,
    content: content,
    metadata: {
      is_isolated_topic: isTopic,
      filename: currentUploadedFile || "",
      word_count: wordsCount
    }
  };

  try {
    if (editId) {
      await api(`/api/business-info/${editId}`, {
        method: "PUT",
        body: JSON.stringify(payload)
      });
      showNotice("Tópico de treinamento atualizado com sucesso.");
    } else {
      await api("/api/business-info", {
        method: "POST",
        body: JSON.stringify(payload)
      });
      showNotice("Tópico de treinamento adicionado à base da IA!");
    }
    resetTrainingForm();
    await loadInfo();
  } catch (err) {
    showNotice(err.message, true);
  }
});

// Botão Nova Informação / Seletor de Tipo para Cards Personalizados
$("#new-info").addEventListener("click", () => {
  if (!paywallCheck()) return;
  $("#info-kind-picker").classList.toggle("hidden");
});

$$(".kind-option").forEach(b => b.addEventListener("click", async () => {
  const kind = b.dataset.kind;
  $("#info-kind-picker").classList.add("hidden");

  // Se já existe um card deste tipo, abre o card existente para concentrar todos os itens no mesmo card
  const existing = kind === "personalizado" ? null : infoCache.find(x => x.kind === kind);
  if (existing) {
    showNotice(`Aberto o card de ${kindNames[kind] || kind} existente.`);
    openExpandBusinessCard(existing.id);
    return;
  }

  // Se ainda não existe, cria o card da categoria e abre diretamente expandido para cadastrar os itens
  try {
    const defaultTitle = kindNames[kind] || "Informações";
    const created = await api("/api/business-info", {
      method: "POST",
      body: JSON.stringify({
        kind: kind,
        title: defaultTitle,
        content: `Lista de ${defaultTitle}`,
        metadata: { items: [], generalNote: "" }
      })
    });
    showNotice(`Card de ${defaultTitle} criado. Adicione os itens.`);
    await loadInfo();
    openExpandBusinessCard(created.id);
  } catch (err) {
    showNotice(err.message, true);
  }
}));

/* Configurações */
$$("[data-setting]").forEach(b => b.addEventListener("click", () => {
  $$("[data-setting]").forEach(x => x.classList.toggle("active", x === b));
  $$(".setting-panel").forEach(x => x.classList.toggle("hidden", x.id !== `setting-${b.dataset.setting}`));
  if (b.dataset.setting === "integration") {
    loadEmailStatus();
  }
  if (b.dataset.setting === "billing") {
    loadBillingStatus();
  }
}));

/* ==============================================================================
   FATURAÇÃO & STRIPE PAYMENTS (PLANO BUSINESS 59€/MÊS)
   ============================================================================== */
let billingConfig = null;
let currentSubscription = null;

/**
 * Aplica ou remove o estado visual de paywall nas páginas sensíveis.
 * Quando sem subscrição: desativa botões de escrita e mostra overlay nos tabs.
 * Quando ativo: remove todas as restrições visuais.
 */
function applyPaywallState(isActive) {
  // Botões de ação bloqueados quando sem subscrição
  const blockedButtons = [
    "#dash-btn-fill-cards",
    "#dash-btn-open-training",
    "#btn-sync-emails-messages",
    "#btn-toggle-auto-reply-messages",
    "#btn-send-owner-reply",
    "#add-variant"
  ];

  blockedButtons.forEach(sel => {
    const el = $(sel);
    if (!el) return;
    if (isActive) {
      el.removeAttribute("data-paywall-locked");
      el.title = "";
    } else {
      el.setAttribute("data-paywall-locked", "1");
      el.title = "Requer Plano Business ativo (59€/mês)";
    }
  });

  // Aplica indicador visual nas sub-abas de Negócio e Configurações bloqueadas
  const paywallTabs = [
    { tab: "#subtab-btn-cards" },
    { tab: "#subtab-btn-stock" },
    { tab: "#subtab-btn-training" },
  ];
  paywallTabs.forEach(({ tab }) => {
    const el = $(tab);
    if (!el) return;
    if (isActive) {
      el.removeAttribute("data-paywall-locked");
    } else {
      el.setAttribute("data-paywall-locked", "1");
    }
  });

  // Bloqueia visualmente os painéis de instruções e respostas obrigatórias nas Configurações
  ["#setting-instructions", "#setting-mandatory", "#setting-integration"].forEach(sel => {
    const panel = $(sel);
    if (!panel) return;
    // Remove overlay existente primeiro
    panel.querySelector(".paywall-page-overlay")?.remove();
    if (!isActive) {
      panel.style.position = "relative";
      const overlay = document.createElement("div");
      overlay.className = "paywall-page-overlay";
      overlay.innerHTML = `
        <div class="paywall-page-overlay-inner">
          <span class="paywall-page-overlay-icon"><svg class="svg-icon" width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><rect x="3" y="11" width="18" height="11" rx="2" ry="2"></rect><path d="M7 11V7a5 5 0 0 1 10 0v4"></path></svg></span>
          <div class="paywall-page-overlay-title">Plano Business Necessário</div>
          <p class="paywall-page-overlay-desc">Ative a sua subscrição de 59€/mês para configurar e personalizar o seu agente IA Drexier.</p>
          <button type="button" class="btn primary" id="paywall-overlay-activate">Ativar Subscrição</button>
        </div>`;
      panel.appendChild(overlay);
      overlay.querySelector("#paywall-overlay-activate")?.addEventListener("click", async (e) => {
        e.preventDefault();
        try {
          closePaywallModal?.();
          await navigate("settings");
          $$("[data-setting]").forEach(x => x.classList.toggle("active", x.dataset.setting === "billing"));
          $$(".setting-panel").forEach(x => x.classList.toggle("hidden", x.id !== "setting-billing"));
          await loadBillingStatus();
          await startStripeCheckout();
        } catch (err) {
          showNotice(err.message, true);
        }
      });
    } else {
      panel.style.position = "";
    }
  });
}

async function loadBillingStatus() {
  try {
    const [cfg, status] = await Promise.all([
      api("/api/billing/config").catch(() => null),
      api("/api/billing/status").catch(() => null)
    ]);

    billingConfig = cfg;
    currentSubscription = status;

    // Atualiza o estado global de acesso SaaS (fonte única da verdade)
    hasActiveSub = !!(status && status.has_active_subscription);

    // Aplica visualmente o estado de paywall nas páginas
    applyPaywallState(hasActiveSub);

    // 1. Alerta de configuração no .env
    const envWarning = $("#billing-env-warning");
    if (envWarning) {
      if (cfg && !cfg.configured) {
        envWarning.classList.remove("hidden");
      } else {
        envWarning.classList.add("hidden");
      }
    }

    if (!status) return;

    // 2. Atualiza badge de status
    const statusBadge = $("#billing-status-badge");
    const paywallBanner = $("#billing-paywall-banner");
    const actionUnsubscribed = $("#billing-action-unsubscribed");
    const actionActive = $("#billing-action-active");
    const actionPastDue = $("#billing-action-past-due");

    if (status.has_active_subscription) {
      // Estado Ativo (59€/mês)
      if (statusBadge) {
        statusBadge.textContent = "Plano Ativo (59€/mês)";
        statusBadge.className = "badge badge-connected";
      }
      actionActive?.classList.remove("hidden");
      actionUnsubscribed?.classList.add("hidden");
      actionPastDue?.classList.add("hidden");

      if (paywallBanner) paywallBanner.classList.add("hidden");

      // Formata data de renovação
      const renewalEl = $("#billing-renewal-date");
      if (renewalEl && status.current_period_end) {
        try {
          const d = new Date(status.current_period_end);
          renewalEl.textContent = d.toLocaleDateString("pt-PT", {
            day: "2-digit",
            month: "long",
            year: "numeric"
          });
        } catch (_) {
          renewalEl.textContent = status.current_period_end;
        }
      } else if (renewalEl) {
        renewalEl.textContent = "Renovação mensal contínua";
      }

    } else if (status.status === "past_due") {
      // Pagamento Recusado / Em Atraso
      if (statusBadge) {
        statusBadge.textContent = "Pagamento Recusado";
        statusBadge.className = "badge badge-disconnected";
        statusBadge.style.background = "#fee2e2";
        statusBadge.style.color = "#991b1b";
      }
      actionPastDue?.classList.remove("hidden");
      actionUnsubscribed?.classList.add("hidden");
      actionActive?.classList.add("hidden");

      if (paywallBanner) {
        paywallBanner.classList.remove("hidden");
        const titleEl = $("#billing-paywall-title");
        const descEl = $("#billing-paywall-desc");
        if (titleEl) titleEl.textContent = "Pagamento Recusado no Cartão";
        if (descEl) descEl.textContent = "Atualize os dados do seu cartão na Stripe para manter o atendimento com IA ativo.";
      }

    } else {
      // Sem plano ativo / Não subscrito
      if (statusBadge) {
        statusBadge.textContent = "Sem Plano Ativo";
        statusBadge.className = "badge badge-disconnected";
      }
      actionUnsubscribed?.classList.remove("hidden");
      actionActive?.classList.add("hidden");
      actionPastDue?.classList.add("hidden");

      if (paywallBanner) {
        paywallBanner.classList.remove("hidden");
        const titleEl = $("#billing-paywall-title");
        const descEl = $("#billing-paywall-desc");
        if (titleEl) titleEl.textContent = "Ative o Plano Business (59€/mês) para desbloquear a sua IA Drexier";
        if (descEl) descEl.textContent = "Acesso às respostas automáticas por e-mail quando o agente estiver ativado, além das ferramentas de treinamento.";
      }
    }

  } catch (err) {
    logger.error("Erro ao carregar status de faturação:", err);
  }
}

async function startStripeCheckout() {
  const btn = $("#btn-subscribe-plan");
  const originalText = btn ? btn.innerHTML : "";
  if (btn) {
    btn.disabled = true;
    btn.innerHTML = `<span>A preparar checkout seguro da Stripe...</span>`;
  }

  try {
    const res = await api("/api/billing/checkout", {
      method: "POST",
      body: JSON.stringify({ base_url: window.location.origin })
    });

    if (res && res.checkout_url) {
      // Redireciona diretamente para a página segura de pagamento da Stripe
      window.location.href = res.checkout_url;
    } else {
      throw new Error("Não foi possível gerar a página de pagamento da Stripe.");
    }
  } catch (err) {
    if (btn) {
      btn.disabled = false;
      btn.innerHTML = originalText;
    }
    showNotice(err.message, true);
  }
}

async function openStripePortal() {
  const btn = $("#btn-manage-subscription") || $("#btn-fix-payment");
  const originalText = btn ? btn.innerHTML : "";
  if (btn) {
    btn.disabled = true;
    btn.innerHTML = `<span>A aceder ao portal seguro...</span>`;
  }

  try {
    const res = await api("/api/billing/portal", {
      method: "POST",
      body: JSON.stringify({ base_url: window.location.origin })
    });

    if (res && res.portal_url) {
      window.location.href = res.portal_url;
    } else {
      throw new Error("Não foi possível abrir o portal da Stripe.");
    }
  } catch (err) {
    if (btn) {
      btn.disabled = false;
      btn.innerHTML = originalText;
    }
    showNotice(err.message, true);
  }
}

// Botões de Ação de Faturação
$("#btn-subscribe-plan")?.addEventListener("click", startStripeCheckout);
$("#btn-manage-subscription")?.addEventListener("click", openStripePortal);
$("#btn-fix-payment")?.addEventListener("click", openStripePortal);

// Botão "Já paguei / Atualizar Status" — força reconciliação com a Stripe
$("#btn-sync-billing-status")?.addEventListener("click", async () => {
  const btn = $("#btn-sync-billing-status");
  const originalText = btn?.innerHTML;
  if (btn) { btn.disabled = true; btn.textContent = "A verificar com Stripe…"; }
  try {
    const status = await api("/api/billing/status?force=true", { cache: "no-store" });
    hasActiveSub = !!(status && status.has_active_subscription);
    applyPaywallState(hasActiveSub);
    if (hasActiveSub) {
      showNotice("Subscrição ativa confirmada! Todas as funcionalidades estão desbloqueadas.");
    } else {
      showNotice("Não encontrámos uma subscrição ativa. Se acabou de pagar, aguarde 30 segundos e tente novamente.", true);
    }
    await loadBillingStatus();
  } catch (err) {
    showNotice(err.message || "Erro ao verificar subscrição.", true);
  } finally {
    if (btn) { btn.disabled = false; btn.innerHTML = originalText; }
  }
});

// Botão de atalho do Dashboard para a aba Faturação
$("#btn-goto-billing")?.addEventListener("click", async (e) => {
  e.preventDefault();
  await navigate("settings");
  $$("[data-setting]").forEach(x => x.classList.toggle("active", x.dataset.setting === "billing"));
  $$(".setting-panel").forEach(x => x.classList.toggle("hidden", x.id !== "setting-billing"));
  loadBillingStatus().catch(() => {});
});

function fillSettings() {
  if (!me) return;
  const f = $("#account-form");
  f.elements.name.value = me.name || "";
  f.elements.email.value = me.email || "";
  f.elements.business_type.value = me.business_type || "Outro";
  f.elements.business_description.value = me.business_description || "";
  f.elements.language.value = me.language || "Português";
  const personalityForm = $("#personality-form");
  personalityForm.elements.personality.value = me.agent_instructions || me.default_agent_personality || "";
  const adoptedStyle = Boolean((me.agent_adopted_style || "").trim());
  $("#adopted-approach-status").textContent = adoptedStyle
    ? "Um estilo de abordagem está ativo e será aplicado às respostas do agente."
    : "";
  $("#btn-undo-adopted-approach").classList.toggle("hidden", !adoptedStyle);
  const mandatory = me.mandatory_responses || {};
  const mf = $("#mandatory-form");
  ["greeting", "unknown", "conversion", "closing"].forEach(k => mf.elements[k].value = mandatory[k] || "");
}

async function loadMe() {
  me = await api("/api/me");
  fillSettings();
}

$("#personality-form").addEventListener("submit", async e => {
  e.preventDefault();
  if (!paywallCheck()) return;
  try {
    const meNow = await api("/api/me", { cache: "no-store" });
    await api("/api/agent-settings", {
      method: "PUT",
      body: JSON.stringify({ instructions: e.target.elements.personality.value.trim(), mandatory_responses: meNow.mandatory_responses || {} })
    });
    me = await api("/api/me", { cache: "no-store" });
    fillSettings();
    showNotice("Postura oficial guardada.");
  } catch (err) {
    showNotice(err.message, true);
  }
});

$("#btn-reset-personality").addEventListener("click", () => {
  $("#personality-form").elements.personality.value = me?.default_agent_personality || "";
  $("#personality-form").requestSubmit();
});

$("#btn-undo-adopted-approach").addEventListener("click", async event => {
  if (!paywallCheck()) return;
  const button = event.currentTarget;
  button.disabled = true;
  try {
    await api("/api/reports/adopted-approach", { method: "DELETE" });
    me = await api("/api/me", { cache: "no-store" });
    fillSettings();
    showNotice("Adoção desfeita. O agente voltou à postura oficial definida.");
  } catch (error) {
    showNotice(error.message, true);
  } finally {
    button.disabled = false;
  }
});

$("#mandatory-form").addEventListener("submit", async e => {
  e.preventDefault();
  if (!paywallCheck()) return;
  try {
    const meNow = await api("/api/me");
    const mandatory = Object.fromEntries(["greeting", "unknown", "conversion", "closing"].map(k => [k, e.target.elements[k].value.trim()]));
    await api("/api/agent-settings", {
      method: "PUT",
      body: JSON.stringify({ instructions: meNow.agent_instructions || "", mandatory_responses: mandatory })
    });
    me = await api("/api/me");
    showNotice("Respostas obrigatórias guardadas.");
  } catch (err) {
    showNotice(err.message, true);
  }
});

$("#account-form").addEventListener("submit", async e => {
  e.preventDefault();
  if (!paywallCheck()) return;
  const d = Object.fromEntries(new FormData(e.target));
  delete d.email;
  try {
    await api("/api/account", { method: "PUT", body: JSON.stringify(d) });
    me = await api("/api/me");
    fillSettings();
    $("#side-user").textContent = me.name;
    showNotice("Conta atualizada.");
  } catch (err) {
    showNotice(err.message, true);
  }
});

$("#delete-account-form")?.addEventListener("submit", async e => {
  e.preventDefault();
  const form = e.currentTarget;
  const passwordInput = form.elements.password;
  const password = passwordInput.value;
  if (!confirm(
    "Eliminar a conta e os dados agora? A assinatura não será renovada, " +
    "mas continuará ativa até ao fim do período já pago. Não haverá reembolso."
  )) return;

  const button = form.querySelector('button[type="submit"]');
  button.disabled = true;
  try {
    const result = await api("/api/account", {
      method: "DELETE",
      body: JSON.stringify({ password })
    });
    alert(result.message);
    logoutNow();
  } catch (err) {
    showNotice(err.message, true);
    passwordInput.value = "";
    passwordInput.focus();
  } finally {
    button.disabled = false;
  }
});

/* ════════════════════════════════════════════════════════════
   INTEGRAÇÃO DE E-MAIL OFICIAL (GOOGLE GMAIL)
   ════════════════════════════════════════════════════════════ */
let emailConfig = null;

async function loadEmailStatus() {
  const loading = $("#email-loading-state");
  const envWarning = $("#email-env-warning");
  const disconnectedView = $("#email-disconnected-view");
  const connectedView = $("#email-connected-view");
  const badge = $("#email-status-badge");

  if (!loading || !disconnectedView || !connectedView) return;

  loading.classList.remove("hidden");
  envWarning?.classList.add("hidden");
  disconnectedView.classList.add("hidden");
  connectedView.classList.add("hidden");

  try {
    // 1. Obtém a configuração pública do Google
    try {
      emailConfig = await api("/api/email/config");
      const hasConfig = emailConfig && emailConfig.google?.configured;
      if (!hasConfig && envWarning) {
        envWarning.classList.remove("hidden");
      }
    } catch (e) {
      console.warn("[Drexier] Não foi possível obter configuração pública de e-mail:", e);
    }

    // 2. Consulta o status da integração de e-mail da conta atual
    const data = await api("/api/email/status");
    loading.classList.add("hidden");

    isTokenNeedsReconnect = Boolean(data.needs_reconnect);
    const reconnectAlert = $("#email-reconnect-alert");
    if (reconnectAlert) reconnectAlert.classList.toggle("hidden", !isTokenNeedsReconnect);

    if (isTokenNeedsReconnect) {
      isEmailConnected = false;
      const reconnectTitle = $("#email-reconnect-alert-title");
      if (reconnectTitle) reconnectTitle.textContent = getEmailReconnectMessage();

      if (badge) {
        badge.textContent = window.t ? window.t("Reconexão Necessária") : "Reconexão Necessária";
        badge.className = "badge badge-disconnected";
        badge.style.background = "var(--color-error-bg, rgba(239, 68, 68, 0.15))";
        badge.style.color = "var(--color-error, #ef4444)";
      }
      const emailPillDisc = $("#pill-email-status");
      if (emailPillDisc) {
        emailPillDisc.textContent = window.t ? window.t("Reconexão Necessária") : "Reconexão Necessária";
        emailPillDisc.className = "channel-pill";
        emailPillDisc.style.color = "var(--color-error, #ef4444)";
      }

      showNotice(getEmailReconnectMessage());
      updateAutoReplyUI(false, true);

      if (data.integration) {
        const it = data.integration;
        const dispProvider = $("#email-display-provider");
        const dispAddr = $("#email-display-address");
        if (dispProvider) dispProvider.textContent = "Google Gmail (Reconexão Necessária)";
        if (dispAddr) dispAddr.textContent = it.email_address || "";
        connectedView.classList.remove("hidden");
        disconnectedView.classList.add("hidden");
      } else {
        disconnectedView.classList.remove("hidden");
        connectedView.classList.add("hidden");
      }
    } else if (data.connected && data.integration) {
      const it = data.integration;
      if (badge) {
        badge.textContent = "Conectado";
        badge.className = "badge badge-connected";
        badge.style.background = "";
        badge.style.color = "";
      }
      const emailPill = $("#pill-email-status");
      if (emailPill) {
        emailPill.textContent = "Conectado";
        emailPill.className = "channel-pill connected";
        emailPill.style.color = "";
      }

      const providerName = "Google Gmail";

      const dispProvider = $("#email-display-provider");
      const dispAddr = $("#email-display-address");
      const infoProv = $("#email-info-provider");
      const infoName = $("#email-info-name");
      const infoLastSync = $("#email-info-last-sync");
      const infoResponseSince = $("#email-info-response-since");

      if (dispProvider) dispProvider.textContent = `${providerName} Conectado`;
      if (dispAddr) dispAddr.textContent = it.email_address;
      if (infoProv) infoProv.textContent = providerName;
      if (infoName) infoName.textContent = it.display_name || me?.name || "Atendimento Oficial";
      if (infoLastSync) {
        infoLastSync.textContent = it.last_sync_at ? new Date(it.last_sync_at).toLocaleString("pt-PT") : "Ainda não sincronizado";
      }
      if (infoResponseSince) {
        infoResponseSince.textContent = it.response_since_at
          ? new Date(it.response_since_at).toLocaleString("pt-PT")
          : "Aguardando pagamento confirmado";
      }

      isEmailConnected = true;
      updateAutoReplyUI(Boolean(it.auto_reply_enabled), true);
      connectedView.classList.remove("hidden");
    } else {
      isEmailConnected = false;
      updateAutoReplyUI(false, false);
      if (badge) {
        badge.textContent = "Desconectado";
        badge.className = "badge badge-disconnected";
        badge.style.background = "";
        badge.style.color = "";
      }
      const emailPillDisc = $("#pill-email-status");
      if (emailPillDisc) {
        emailPillDisc.textContent = "Desconectado";
        emailPillDisc.className = "channel-pill";
        emailPillDisc.style.color = "";
      }
      disconnectedView.classList.remove("hidden");
    }
    syncGlobalAgentState();
  } catch (err) {
    loading.classList.add("hidden");
    disconnectedView.classList.remove("hidden");
    showNotice("Não foi possível carregar o estado do e-mail: " + err.message, true);
  }
}

// Conectar via Google Gmail (OAuth 2.0 Oficial)
$("#btn-connect-google")?.addEventListener("click", async () => {
  if (!paywallCheck()) return;
  const statusEl = $("#email-connect-status");
  try {
    if (statusEl) statusEl.textContent = "A preparar ligação segura com a Google...";
    const res = await api(`/api/email/oauth/google/url?frontend_url=${encodeURIComponent(window.location.origin)}`);
    if (res && res.url) {
      if (statusEl) statusEl.textContent = "A redirecionar para a página oficial da Google...";
      window.location.href = res.url;
    } else {
      throw new Error("URL de autenticação Google não fornecida pelo servidor.");
    }
  } catch (err) {
    if (statusEl) statusEl.textContent = "";
    showNotice(err.message, true);
  }
});

// Desconectar E-mail
$("#btn-email-disconnect")?.addEventListener("click", async () => {
  if (!confirm("Tem a certeza de que deseja desconectar o e-mail oficial desta conta? A IA Drexier deixará de responder aos e-mails recebidos até voltar a conectar.")) {
    return;
  }
  try {
    await api("/api/email/disconnect", { method: "POST" });
    showNotice("E-mail desconectado com sucesso.");
    await loadEmailStatus();
  } catch (err) {
    showNotice(err.message, true);
  }
});
$("#btn-email-reconnect-disconnect")?.addEventListener("click", () => {
  $("#btn-email-disconnect")?.click();
});

// Sincronização manual de e-mails
async function handleEmailSync(triggerBtn) {
  if (!paywallCheck()) return;
  const tr = window.t || ((s) => s);
  const labelSpan = triggerBtn?.querySelector("span");
  if (triggerBtn) {
    triggerBtn.disabled = true;
    triggerBtn.classList.add("is-syncing");
    if (labelSpan) labelSpan.textContent = tr("A sincronizar...");
    else triggerBtn.textContent = tr("A sincronizar...");
  }
  setAgentStatus("responding");
  try {
    const res = await api("/api/email/sync", { method: "POST" });
    showNotice(res.message || tr("Sincronização concluída com sucesso!"));
    await loadEmailStatus();
    if (activePage === "messages") {
      await loadContacts();
    }
  } catch (err) {
    showNotice(err.message, true);
  } finally {
    if (triggerBtn) {
      triggerBtn.disabled = false;
      triggerBtn.classList.remove("is-syncing");
      const defaultLabel = triggerBtn.id === "btn-sync-emails-messages" ? tr("Sincronizar E-mails") : tr("Sincronizar E-mails Agora");
      if (labelSpan) labelSpan.textContent = defaultLabel;
      else triggerBtn.textContent = defaultLabel;
    }
  }
}

$("#btn-email-sync")?.addEventListener("click", (e) => handleEmailSync(e.currentTarget));
$("#btn-sync-emails-messages")?.addEventListener("click", (e) => handleEmailSync(e.currentTarget));

// Controlo de Respostas Automáticas do E-mail
function updateAutoReplyUI(enabled, connected = true) {
  const autoReplyText = $("#email-info-auto-reply");
  const autoReplyBtn = $("#btn-toggle-auto-reply");
  const msgToggleBtn = $("#btn-toggle-auto-reply-messages");
  const liveStatusDot = $("#live-status-dot");
  const liveStatusBar = $("#conversation-live-status");
  const liveStatusText = $("#live-status-text");

  if (isTokenNeedsReconnect) {
    if (autoReplyText) {
      autoReplyText.textContent = window.t ? window.t("Pausada") : "Pausada";
      autoReplyText.className = "integration-text-muted";
    }
    if (autoReplyBtn) {
      autoReplyBtn.textContent = window.t ? window.t("Reconexão Necessária") : "Reconexão Necessária";
      autoReplyBtn.disabled = true;
    }
    if (msgToggleBtn) {
      msgToggleBtn.textContent = window.t ? window.t("Respostas IA: Pausadas") : "Respostas IA: Pausadas";
      msgToggleBtn.className = "btn outline small";
      msgToggleBtn.style.borderColor = "#ef4444";
      msgToggleBtn.style.color = "#dc2626";
    }
    if (liveStatusDot) liveStatusDot.className = "live-pulse-dot paused";
    if (liveStatusBar) liveStatusBar.className = "conversation-live-bar paused";
    if (liveStatusText) {
      liveStatusText.textContent = getEmailReconnectMessage();
    }
    return;
  }

  if (!connected) {
    if (autoReplyText) {
      autoReplyText.textContent = "Desconectado";
      autoReplyText.className = "integration-text-muted";
    }
    if (autoReplyBtn) {
      autoReplyBtn.textContent = "Desativado";
      autoReplyBtn.disabled = true;
    }
    if (msgToggleBtn) {
      msgToggleBtn.textContent = "Respostas IA: Desconectado";
      msgToggleBtn.className = "btn outline small";
    }
    return;
  }

  if (autoReplyBtn) autoReplyBtn.disabled = false;

  if (enabled) {
    if (autoReplyText) {
      autoReplyText.textContent = "Ativa";
      autoReplyText.className = "integration-text-success";
    }
    if (autoReplyBtn) {
      autoReplyBtn.textContent = "Desativar";
    }
    if (msgToggleBtn) {
      msgToggleBtn.textContent = "Respostas IA: Ativas";
      msgToggleBtn.className = "btn outline small";
      msgToggleBtn.style.borderColor = "#10b981";
      msgToggleBtn.style.color = "#059669";
    }
    if (liveStatusDot) liveStatusDot.className = "live-pulse-dot";
    if (liveStatusBar) liveStatusBar.className = "conversation-live-bar";
    if (liveStatusText) {
      liveStatusText.textContent = "Atendimento oficial por e-mail ativo · A IA Drexier responde automaticamente em tempo real a todas as mensagens enviadas ao seu e-mail vinculado.";
    }
  } else {
    if (autoReplyText) {
      autoReplyText.textContent = "Pausada";
      autoReplyText.className = "integration-text-muted";
    }
    if (autoReplyBtn) {
      autoReplyBtn.textContent = "Ativar";
    }
    if (msgToggleBtn) {
      msgToggleBtn.textContent = "Respostas IA: Pausadas";
      msgToggleBtn.className = "btn outline small";
      msgToggleBtn.style.borderColor = "#f59e0b";
      msgToggleBtn.style.color = "#d97706";
    }
    if (liveStatusDot) liveStatusDot.className = "live-pulse-dot paused";
    if (liveStatusBar) liveStatusBar.className = "conversation-live-bar paused";
    if (liveStatusText) {
      liveStatusText.textContent = "Respostas automáticas pausadas · As mensagens são recebidas no painel, mas a IA não enviará respostas automáticas por e-mail.";
    }
  }
}

async function toggleAutoReply() {
    if (!paywallCheck()) return;
    if (isTokenNeedsReconnect) {
      showNotice(getEmailReconnectMessage());
      return;
    }
    try {
      const statusData = await api("/api/email/status");
      if (statusData.needs_reconnect) {
        showNotice(getEmailReconnectMessage());
        return;
      }
      if (!statusData.connected) {
        showNotice("Conecte primeiro o seu e-mail nas configurações para gerir as respostas automáticas.", true);
        return;
      }
      const currentEnabled = Boolean(statusData.integration.auto_reply_enabled);
      const newEnabled = !currentEnabled;
      const res = await api("/api/email/auto-reply", {
        method: "POST",
        body: JSON.stringify({ enabled: newEnabled })
      });
      showNotice(res.message);
      updateAutoReplyUI(newEnabled, true);
      const msgToggleBtnLocal = $("#btn-toggle-auto-reply-messages");
      if (msgToggleBtnLocal) {
        msgToggleBtnLocal.textContent = res.auto_reply_enabled ? "Respostas IA: Ativas" : "Respostas IA: Pausadas";
      }
      await loadEmailStatus();
    } catch (err) {
      showNotice(err.message, true);
    }
  }

$("#btn-toggle-auto-reply")?.addEventListener("click", toggleAutoReply);
$("#btn-toggle-auto-reply-messages")?.addEventListener("click", toggleAutoReply);

$$("[data-channel='email']").forEach(btn => {
  btn.addEventListener("click", () => loadEmailStatus());
});

function scheduleNextPoll(delayMs = 5000) {
  if (livePollTimeoutId) clearTimeout(livePollTimeoutId);
  livePollTimeoutId = setTimeout(async () => {
    if (!token || document.hidden) {
      scheduleNextPoll(8000);
      return;
    }
    if (isPollingActive) {
      scheduleNextPoll(3000);
      return;
    }
    isPollingActive = true;
    try {
      await loadEmailStatus();
      if (activePage === "messages") {
        await loadContacts();
      } else if (activePage === "dashboard") {
        await loadDashboard();
      }
    } catch (_) {
    } finally {
      isPollingActive = false;
      const nextDelay = activePage === "dashboard" ? 5000 : 8000;
      scheduleNextPoll(nextDelay);
    }
  }, delayMs);
}

function startLivePolling() {
  scheduleNextPoll(3000);
}

function stopLivePolling() {
  if (livePollTimeoutId) {
    clearTimeout(livePollTimeoutId);
    livePollTimeoutId = null;
  }
}

document.addEventListener("visibilitychange", () => {
  if (!document.hidden && token) {
    scheduleNextPoll(1000);
  }
});

if (token) {
  openApp();
  boot();
} else {
  showLanding();
}

/* ============================================================
   INICIALIZAÇÃO DA LANDING PAGE E NAVEGAÇÃO
   ============================================================ */
document.addEventListener("DOMContentLoaded", () => {
  // ==========================================================
  // SIDEBAR COLLAPSIBLE TOGGLE (250px <-> 76px)
  // ==========================================================
  const sidebar = $(".sidebar");
  const sidebarToggleBtn = $("#sidebar-toggle-btn");
  const isSidebarCollapsed = localStorage.getItem("drexier_sidebar_collapsed") === "true";

  if (isSidebarCollapsed && sidebar) {
    sidebar.classList.add("is-collapsed");
  }

  sidebarToggleBtn?.addEventListener("click", () => {
    if (!sidebar) return;
    const collapsed = sidebar.classList.toggle("is-collapsed");
    localStorage.setItem("drexier_sidebar_collapsed", collapsed ? "true" : "false");
  });

  // ==========================================================
  // DASHBOARD PERIOD TABS
  // ==========================================================
  $$("#dashboard-period-tabs .period-btn").forEach(btn => {
    btn.addEventListener("click", () => {
      $$("#dashboard-period-tabs .period-btn").forEach(b => b.classList.remove("active"));
      btn.classList.add("active");
      const period = btn.dataset.period;
      if (dashboardCacheData) {
        if (period === "today") {
          renderBars("#dashboard-chart", [
            { date: "24h anteriores", count: dashboardCacheData.yesterday_contacts ?? 0 },
            { date: "Últimas 24h", count: dashboardCacheData.today_contacts ?? 0 }
          ]);
        } else if (period === "7d") {
          const base = dashboardCacheData.total_contacts || 10;
          renderBars("#dashboard-chart", [
            { date: "D-6", count: Math.max(1, Math.round(base * 0.1)) },
            { date: "D-5", count: Math.max(1, Math.round(base * 0.15)) },
            { date: "D-4", count: Math.max(1, Math.round(base * 0.12)) },
            { date: "D-3", count: Math.max(1, Math.round(base * 0.2)) },
            { date: "D-2", count: Math.max(1, Math.round(base * 0.18)) },
            { date: "24h anteriores", count: dashboardCacheData.yesterday_contacts ?? 0 },
            { date: "Últimas 24h", count: dashboardCacheData.today_contacts ?? 0 }
          ]);
        } else if (period === "30d") {
          const base = dashboardCacheData.total_contacts || 20;
          renderBars("#dashboard-chart", [
            { date: "Sem 1", count: Math.max(2, Math.round(base * 0.2)) },
            { date: "Sem 2", count: Math.max(3, Math.round(base * 0.25)) },
            { date: "Sem 3", count: Math.max(4, Math.round(base * 0.3)) },
            { date: "Sem 4", count: Math.max(5, Math.round(base * 0.25)) }
          ]);
        }
      }
    });
  });

  // ==========================================================
  // AGENT STUDIO SUBTABS CONTROLLER
  // ==========================================================
  $$(".agent-studio-subtab").forEach(tab => {
    tab.addEventListener("click", () => {
      const targetId = tab.dataset.agentTab;
      $$(".agent-studio-subtab").forEach(t => t.classList.toggle("active", t === tab));
      $$(".agent-studio-card").forEach(c => {
        c.classList.toggle("hidden", c.id !== `agent-tab-${targetId}`);
      });
    });
  });

  // Botões de navegação na Landing Page
  $("#lp-btn-login")?.addEventListener("click", () => showAuth("login"));
  $("#lp-link-footer-login")?.addEventListener("click", (e) => {
    e.preventDefault();
    showAuth("login");
  });

  // Botões de Começar Agora / Criar Conta
  const signupTriggers = [
    "#lp-btn-signup-nav",
    "#lp-btn-hero-start",
    "#lp-btn-cta-compare",
    "#lp-btn-final-start",
    "#lp-link-footer-signup"
  ];
  signupTriggers.forEach(sel => {
    $(sel)?.addEventListener("click", (e) => {
      e.preventDefault();
      showAuth("signup");
    });
  });

  $$(".lp-cta-btn").forEach(btn => {
    btn.addEventListener("click", () => showAuth("signup"));
  });

  // Botão Voltar à Landing Page a partir do Auth
  $("#btn-back-to-landing")?.addEventListener("click", () => showLanding());

  // Abas interativas da Vitrine Hero (Gmail / Quadro / Studio)
  $$(".lp-hero-tab").forEach(tab => {
    tab.addEventListener("click", () => {
      const targetPane = tab.dataset.tab;
      $$(".lp-hero-tab").forEach(t => t.classList.toggle("active", t === tab));
      $$(".lp-hero-pane").forEach(p => p.classList.toggle("active", p.dataset.pane === targetPane));
    });
  });

  // Abas interativas do Simulador de Cenários Setoriais
  $$(".lp-scenario-tab").forEach(tab => {
    tab.addEventListener("click", () => {
      const targetScenario = tab.dataset.scenario;
      $$(".lp-scenario-tab").forEach(t => t.classList.toggle("active", t === tab));
      $$(".lp-scenario-pane").forEach(p => p.classList.toggle("active", p.dataset.scenario === targetScenario));
    });
  });

  // Acordeão FAQ interativo com clique para abrir/fechar suave
  $$(".lp-faq-question").forEach(q => {
    q.addEventListener("click", () => {
      const item = q.closest(".lp-faq-item");
      const wasExpanded = q.getAttribute("aria-expanded") === "true";
      $$(".lp-faq-item").forEach(other => {
        if (other !== item) {
          other.classList.remove("active");
          other.querySelector(".lp-faq-question")?.setAttribute("aria-expanded", "false");
        }
      });
      item?.classList.toggle("active", !wasExpanded);
      q.setAttribute("aria-expanded", !wasExpanded ? "true" : "false");
    });
  });

  // Limpar ponto de notificação ao navegar para Mensagens
  $$("[data-page='messages']").forEach(btn => {
    btn.addEventListener("click", () => {
      $("#nav-messages-dot")?.classList.add("hidden");
    });
  });
});

// Listener para atualização dinâmica ultra-responsiva quando o idioma é alterado pelo utilizador
window.addEventListener("drexier:languagechange", () => {
  if (!token) return; // Não faz nada com áreas internas se não autenticado

  if (typeof activePage !== "undefined" && activePage && pageMeta[activePage]) {
    const meta = pageMeta[activePage];
    const t = window.t || ((x) => x);
    $("#page-title").textContent = t(meta[0]);
    $("#page-subtitle").textContent = t(meta[1]);
  }

  // Atualização instantânea em memória (0ms de latência)
  if (activePage === "dashboard" && dashboardCacheData) {
    renderDashboardData(dashboardCacheData);
  } else if (activePage === "business" && infoCache.length) {
    renderCardsFromCache();
  } else if (activePage === "settings") {
    fillSettings();
  }
});


/* ============================================================
   CONTROLO DE NÍVEIS DE AUTOMAÇÃO DA IA
   ============================================================ */
function renderAutomationLevelUI(level) {
  currentAutomationLevel = level;
  try { localStorage.setItem("drexier_automation_level", level); } catch(_) {}

  const indicator = $("#auto-level-indicator");
  const label = $("#auto-level-current-label");
  const topbarPill = $("#topbar-agent-status");
  const sideAgentStatus = $("#side-agent-status");

  let labelText = "Totalmente Automático";
  let dotClass = "full";
  let pillText = "IA Ativa";

  if (level === "semi") {
    labelText = "Semi-automático";
    dotClass = "semi";
    pillText = "IA: Semi";
  } else if (level === "disabled") {
    labelText = "Desativado";
    dotClass = "disabled";
    pillText = "Agente Desativado";
  }

  if (indicator) {
    indicator.className = `auto-level-dot ${dotClass}`;
  }
  if (label) {
    label.textContent = labelText;
  }
  if (topbarPill) {
    const isReady = level !== "disabled";
    topbarPill.className = `topbar-agent-pill ${isReady ? "active" : "inactive"}`;
    const span = topbarPill.querySelector("span:last-child");
    if (span) span.textContent = pillText;
  }
  if (sideAgentStatus) {
    const isReady = level !== "disabled";
    sideAgentStatus.className = `sidebar-agent-status ${isReady ? "active" : "inactive"}`;
    const span = sideAgentStatus.querySelector("span:last-child");
    if (span) span.textContent = isReady ? (level === "full" ? "Agente Total" : "Agente Semi") : "Agente Desativado";
  }

  // Marca ativo no menu dropdown
  $$(".automation-menu-item").forEach(item => {
    item.classList.toggle("active", item.dataset.level === level);
  });

  // Atualiza botão do Agent Switch na aba Mensagens
  const msgSwitch = $("#btn-toggle-agent-global");
  if (msgSwitch) {
    msgSwitch.disabled = false;
    msgSwitch.classList.toggle("active", level !== "disabled");
    msgSwitch.setAttribute("aria-checked", level !== "disabled" ? "true" : "false");
    msgSwitch.setAttribute(
      "aria-label",
      level !== "disabled" ? "Desativar respostas automáticas do agente" : "Ativar respostas automáticas do agente"
    );
  }
}

async function loadAutomationLevel() {
  try {
    const res = await api("/api/agent/automation-level");
    if (res && res.level) {
      renderAutomationLevelUI(res.level);
    }
  } catch(e) {
    renderAutomationLevelUI(currentAutomationLevel || "full");
  }
}

async function setAutomationLevel(newLevel) {
  renderAutomationLevelUI(newLevel);
  try {
    await api("/api/agent/automation-level", {
      method: "POST",
      body: JSON.stringify({ level: newLevel })
    });
    const levelNames = {
      full: "Totalmente Automático (IA responde automaticamente)",
      semi: "Semi-automático (IA responde a dúvidas pontuais)",
      disabled: "Desativado (IA pausada)"
    };
    if (newLevel === "disabled") {
      showNotice("Agente pausado com sucesso. A IA não responderá às mensagens.");
    } else {
      showNotice(`Agente ativado! Nível: ${levelNames[newLevel] || newLevel}`);
    }
    syncGlobalAgentState();
  } catch(err) {
    showNotice(err.message, true);
    await loadAutomationLevel();
  }
}

function setupAutomationLevelListeners() {
  const trigger = $("#btn-automation-level-trigger");
  const menu = $("#automation-level-menu");

  if (trigger && menu) {
    trigger.onclick = (e) => {
      e.stopPropagation();
      const isHidden = menu.classList.contains("hidden");
      menu.classList.toggle("hidden", !isHidden);
      trigger.setAttribute("aria-expanded", isHidden ? "true" : "false");
    };

    document.addEventListener("click", (e) => {
      if (!menu.contains(e.target) && e.target !== trigger) {
        menu.classList.add("hidden");
        trigger.setAttribute("aria-expanded", "false");
      }
    });

    $$(".automation-menu-item").forEach(item => {
      item.onclick = async (e) => {
        e.stopPropagation();
        menu.classList.add("hidden");
        trigger.setAttribute("aria-expanded", "false");
        const level = item.dataset.level;
        if (level) {
          await setAutomationLevel(level);
        }
      };
    });
  }

  // Interação mestre com o botão interruptor e a caixa inteira na aba mensagens
  const handleToggleAgent = async (e) => {
    e?.preventDefault?.();
    e?.stopPropagation?.();
    if (!paywallCheck()) return;
    const nextLevel = currentAutomationLevel === "disabled" ? "full" : "disabled";
    await setAutomationLevel(nextLevel);
  };

  const agentGlobalBtn = $("#btn-toggle-agent-global");
  if (agentGlobalBtn) {
    agentGlobalBtn.onclick = handleToggleAgent;
  }
  const agentToggleBox = $("#agent-toggle-box");
  if (agentToggleBox) {
    agentToggleBox.onclick = (e) => {
      if (e.target !== agentGlobalBtn && !agentGlobalBtn?.contains(e.target)) {
        handleToggleAgent(e);
      }
    };
  }
}
