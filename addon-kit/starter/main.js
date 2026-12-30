const note = document.getElementById("note");
const state = document.getElementById("state");

async function start() {
  note.value = (await vbh.storage.get("note")) ?? "";
  note.addEventListener("input", async () => {
    await vbh.storage.set("note", note.value);
    state.textContent = "Saved.";
  });
}

start();
