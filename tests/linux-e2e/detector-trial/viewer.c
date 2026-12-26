/* One web view with the settings of the app that matter here. Prints each new title. */
#include <webkit2/webkit2.h>

static void title(GObject *view, GParamSpec *spec, gpointer data) {
  const char *text = webkit_web_view_get_title(WEBKIT_WEB_VIEW(view));
  if (text && *text) g_print("TITLE %s\n", text);
}

static void ended(WebKitWebView *view, WebKitWebProcessTerminationReason reason, gpointer data) {
  g_print("ENDED %d\n", reason);
  exit(3);
}

int main(int count, char **words) {
  gtk_init(&count, &words);
  g_print("WEBKIT %u.%u.%u\n", webkit_get_major_version(), webkit_get_minor_version(),
          webkit_get_micro_version());
  GtkWidget *window = gtk_window_new(GTK_WINDOW_TOPLEVEL), *view = webkit_web_view_new();
  gtk_window_set_default_size(GTK_WINDOW(window), 1200, 700);
  g_object_set(webkit_web_view_get_settings(WEBKIT_WEB_VIEW(view)),
               "enable-write-console-messages-to-stdout", TRUE, NULL);
  g_signal_connect(view, "notify::title", G_CALLBACK(title), NULL);
  g_signal_connect(view, "web-process-terminated", G_CALLBACK(ended), NULL);
  gtk_container_add(GTK_CONTAINER(window), view);
  gtk_widget_show_all(window);
  webkit_web_view_load_uri(WEBKIT_WEB_VIEW(view), words[1]);
  gtk_main();
}
