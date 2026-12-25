/* A camera for a computer without one.
 *
 * WebKitGTK finds cameras through GStreamer's device monitor, so a device
 * provider is all it takes: no kernel module, no /dev/video, nothing outside
 * the container. The picture is LAB_CAMERA_PIPELINE, any GStreamer source.
 * LAB_CAMERA_MEMORY=dmabuf hands its frames over the way a real camera does. */
#define PACKAGE "labcamera"
#include <gst/gst.h>
#include <stdlib.h>

GType lab_dmabuf_get_type (void); /* labdmabuf.c */

#define CAPS "video/x-raw,format=I420,width=640,height=480,framerate=30/1"
#define TEST_PICTURE "videotestsrc is-live=true pattern=ball"

G_DECLARE_FINAL_TYPE (LabCamera, lab_camera, LAB, CAMERA, GstDevice)
struct _LabCamera { GstDevice parent; };
G_DEFINE_TYPE (LabCamera, lab_camera, GST_TYPE_DEVICE)

static GstElement *
lab_camera_create_element (GstDevice *device, const gchar *name)
{
  const char *picture = getenv ("LAB_CAMERA_PIPELINE");
  const char *last = g_strcmp0 (getenv ("LAB_CAMERA_MEMORY"), "dmabuf") ? "" : " ! labdmabuf";
  char *pipeline = g_strdup_printf ("%s ! capsfilter caps=" CAPS "%s",
      picture ? picture : TEST_PICTURE, last);
  GError *error = NULL;
  GstElement *bin = gst_parse_bin_from_description (pipeline, TRUE, &error);
  if (error)
    g_error ("labcamera: %s: %s", pipeline, error->message);
  if (name)
    gst_object_set_name (GST_OBJECT (bin), name);
  g_free (pipeline);
  return bin;
}

static void
lab_camera_class_init (LabCameraClass *klass)
{
  GST_DEVICE_CLASS (klass)->create_element = lab_camera_create_element;
}

static void lab_camera_init (LabCamera *camera) { (void) camera; }

G_DECLARE_FINAL_TYPE (LabProvider, lab_provider, LAB, PROVIDER, GstDeviceProvider)
struct _LabProvider { GstDeviceProvider parent; };
G_DEFINE_TYPE (LabProvider, lab_provider, GST_TYPE_DEVICE_PROVIDER)

static GstDevice *
lab_camera_new (void)
{
  GstCaps *caps = gst_caps_from_string (CAPS);
  GstStructure *properties =
      gst_structure_new ("lab-camera", "node.name", G_TYPE_STRING, "lab-camera", NULL);
  GstDevice *camera = g_object_new (lab_camera_get_type (), "display-name", "Lab Camera",
      "caps", caps, "device-class", "Video/Source", "properties", properties, NULL);
  gst_caps_unref (caps);
  gst_structure_free (properties);
  return camera;
}

static GList *
lab_provider_probe (GstDeviceProvider *provider)
{
  (void) provider;
  return g_list_append (NULL, gst_object_ref_sink (lab_camera_new ()));
}

static gboolean
lab_provider_start (GstDeviceProvider *provider)
{
  gst_device_provider_device_add (provider, lab_camera_new ());
  return TRUE;
}

static void
lab_provider_class_init (LabProviderClass *klass)
{
  GstDeviceProviderClass *provider = GST_DEVICE_PROVIDER_CLASS (klass);
  provider->probe = lab_provider_probe;
  provider->start = lab_provider_start;
  gst_device_provider_class_set_static_metadata (provider, "Lab camera", "Source/Video",
      "One camera for the lab", "AMS Access");
}

static void lab_provider_init (LabProvider *provider) { (void) provider; }

static gboolean
plugin_init (GstPlugin *plugin)
{
  return gst_element_register (plugin, "labdmabuf", GST_RANK_NONE, lab_dmabuf_get_type ())
      && gst_device_provider_register (plugin, "labcameraprovider", GST_RANK_PRIMARY,
          lab_provider_get_type ());
}

/* 1.20, the oldest GStreamer that has to take it: the one inside the AppImage. */
GST_PLUGIN_DEFINE (1, 20, labcamera, "Lab camera", plugin_init,
    "1.0", "LGPL", PACKAGE, "https://amsaccess.com")
