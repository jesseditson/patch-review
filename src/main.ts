import "./style.css";
import "./themes.css";
import { createListView } from "./list-view.ts";
import { openReview } from "./review-view.ts";
import { loadState } from "./store.ts";
import { applyTheme } from "./theme.ts";
import { watchForUpdates } from "./update.ts";

const app = document.getElementById("app")!;

await loadState();
applyTheme();

const list = createListView((pr) => {
  const review = openReview(pr, () => {
    app.replaceChildren(list.element);
    list.shown();
  });
  app.replaceChildren(review);
});
app.replaceChildren(list.element);
list.shown();
watchForUpdates();
