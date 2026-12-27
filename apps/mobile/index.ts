// The app's entry (package.json `main`). The background tasks are defined
// before expo-router: a headless start runs this file and no route file.
import "@/tasks/define";
import "expo-router/entry";
