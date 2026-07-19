const form = document.querySelector("#options-form");
const serverUrl = document.querySelector("#server-url");
const apiToken = document.querySelector("#api-token");
const saveMhtml = document.querySelector("#save-mhtml");
const status = document.querySelector("#status");

const config = await chrome.storage.local.get({ serverUrl: "http://127.0.0.1:3210", apiToken: "", saveMhtml: true });
serverUrl.value = config.serverUrl;
apiToken.value = config.apiToken;
saveMhtml.checked = config.saveMhtml;

async function testConnection() {
  status.className = "status";
  status.textContent = "正在测试连接…";
  try {
    const baseUrl = serverUrl.value.replace(/\/+$/, "");
    const healthResponse = await fetch(`${baseUrl}/api/health`);
    const health = await healthResponse.json();
    if (!healthResponse.ok || !health.ok) throw new Error(`HTTP ${healthResponse.status}`);
    const authResponse = await fetch(`${baseUrl}/api/auth-check`, {
      method: "POST",
      headers: { authorization: `Bearer ${apiToken.value.trim()}` }
    });
    const auth = await authResponse.json().catch(() => ({}));
    if (!authResponse.ok || !auth.ok) {
      throw new Error(auth.error?.message || "配对码无效");
    }
    status.textContent = `连接与配对成功：${health.name} ${health.version}`;
    status.classList.add("success");
    return true;
  } catch (error) {
    status.textContent = `无法连接本机服务：${error.message}`;
    status.classList.add("error");
    return false;
  }
}

form.addEventListener("submit", async (event) => {
  event.preventDefault();
  await chrome.storage.local.set({
    serverUrl: serverUrl.value.replace(/\/+$/, ""),
    apiToken: apiToken.value.trim(),
    saveMhtml: saveMhtml.checked
  });
  if (await testConnection()) status.textContent += "；设置已保存。";
});

document.querySelector("#test-button").addEventListener("click", testConnection);
