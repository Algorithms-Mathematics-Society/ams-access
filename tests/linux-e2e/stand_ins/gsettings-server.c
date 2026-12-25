/* gsettings without the start-up cost, for a computer that is busy.
 *
 * The app starts the gsettings tool about 400 times to switch the shortcuts
 * off, and gives up after 8 seconds. On a busy build machine starting it takes
 * longer than that allows. This answers the same requests through the same
 * library from one process; gsettings-client.c is what the app starts. The
 * suite itself reads the settings with the real tool. */
#include <gio/gio.h>
#include <gio/gunixsocketaddress.h>
#include <string.h>

static GString *
answer (char **words)
{
  GSettingsSchemaSource *source = g_settings_schema_source_get_default ();
  GString *out = g_string_new ("0");
  guint count = g_strv_length (words);

  if (count == 1 && g_str_equal (words[0], "list-schemas")) {
    g_auto (GStrv) names = NULL;
    g_settings_schema_source_list_schemas (source, TRUE, &names, NULL);
    for (char **name = names; *name; name++)
      g_string_append_printf (out, "%s\n", *name);
    return out;
  }
  g_autoptr (GSettingsSchema) schema =
      count > 1 ? g_settings_schema_source_lookup (source, words[1], TRUE) : NULL;
  if (!schema)
    return g_string_assign (out, "1");
  if (count == 2 && g_str_equal (words[0], "list-keys")) {
    g_auto (GStrv) keys = g_settings_schema_list_keys (schema);
    for (char **key = keys; *key; key++)
      g_string_append_printf (out, "%s\n", *key);
    return out;
  }
  if (count < 3 || !g_settings_schema_has_key (schema, words[2]))
    return g_string_assign (out, "1");

  g_autoptr (GSettings) settings = g_settings_new (words[1]);
  if (g_str_equal (words[0], "writable")) {
    g_string_append (out, g_settings_is_writable (settings, words[2]) ? "true\n" : "false\n");
  } else if (g_str_equal (words[0], "get")) {
    g_autoptr (GVariant) value = g_settings_get_value (settings, words[2]);
    g_autofree char *text = g_variant_print (value, TRUE);
    g_string_append_printf (out, "%s\n", text);
  } else if (g_str_equal (words[0], "reset")) {
    g_settings_reset (settings, words[2]);
  } else if (g_str_equal (words[0], "set") && count == 4) {
    g_autoptr (GSettingsSchemaKey) key = g_settings_schema_get_key (schema, words[2]);
    g_autoptr (GVariant) value =
        g_variant_parse (g_settings_schema_key_get_value_type (key), words[3], NULL, NULL, NULL);
    if (!value || !g_settings_set_value (settings, words[2], value))
      return g_string_assign (out, "1");
  } else {
    return g_string_assign (out, "1");
  }
  g_settings_sync ();
  return out;
}

int
main (int argc, char **argv)
{
  g_autoptr (GSocketListener) listener = g_socket_listener_new ();
  g_autoptr (GSocketAddress) address = g_unix_socket_address_new (argv[argc - 1]);
  if (!g_socket_listener_add_address (listener, address, G_SOCKET_TYPE_STREAM,
          G_SOCKET_PROTOCOL_DEFAULT, NULL, NULL, NULL))
    return 1;
  for (;;) {
    char request[4096] = { 0 };
    g_autoptr (GSocketConnection) client = g_socket_listener_accept (listener, NULL, NULL, NULL);
    if (!client || g_input_stream_read (g_io_stream_get_input_stream (G_IO_STREAM (client)),
            request, sizeof request - 1, NULL, NULL) <= 0)
      continue;
    g_auto (GStrv) words = g_strsplit (request, "\n", -1);
    g_autoptr (GString) out = answer (words);
    g_output_stream_write_all (g_io_stream_get_output_stream (G_IO_STREAM (client)), out->str,
        out->len, NULL, NULL, NULL);
  }
}
