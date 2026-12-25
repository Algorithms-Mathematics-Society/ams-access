/* `labdmabuf`: copies each frame into dma-buf memory, which is how a real camera
 * delivers it (v4l2src). GStreamer treats such frames differently: before 1.24 it
 * stores the graphics driver's view of a frame on the frame itself, and two
 * players of one camera get in each other's way.
 *
 * The kernel makes the dma-bufs from ordinary memory through /dev/udmabuf, so no
 * graphics card and no camera is needed. */
#define _GNU_SOURCE
#include <errno.h>
#include <fcntl.h>
#include <gst/allocators/gstdmabuf.h>
#include <gst/base/gstbasetransform.h>
#include <gst/video/gstvideofilter.h>
#include <gst/video/gstvideopool.h>
#include <linux/udmabuf.h>
#include <sys/ioctl.h>
#include <sys/mman.h>
#include <unistd.h>

/* To begin with: more only when all are in use. The same ones return all the time,
 * as with a real camera. */
#define FRAMES 4

/* An allocator for the frames */
G_DECLARE_FINAL_TYPE (LabFrames, lab_frames, LAB, FRAMES, GstDmaBufAllocator)
struct _LabFrames { GstDmaBufAllocator parent; };
G_DEFINE_TYPE (LabFrames, lab_frames, GST_TYPE_DMABUF_ALLOCATOR)

static int
new_dmabuf (gsize size)
{
  int device = open ("/dev/udmabuf", O_RDWR | O_CLOEXEC);
  int pages = memfd_create ("lab-camera-frame", MFD_CLOEXEC | MFD_ALLOW_SEALING);
  struct udmabuf_create request = { .memfd = pages, .flags = UDMABUF_FLAGS_CLOEXEC, .size = size };
  int dmabuf = -1;
  if (device >= 0 && pages >= 0 && ftruncate (pages, size) == 0
      && fcntl (pages, F_ADD_SEALS, F_SEAL_SHRINK) == 0)
    dmabuf = ioctl (device, UDMABUF_CREATE, &request);
  if (dmabuf < 0)
    g_error ("labdmabuf: no dma-buf from /dev/udmabuf: %s", g_strerror (errno));
  close (pages);
  close (device);
  return dmabuf;
}

static GstMemory *
lab_frames_alloc (GstAllocator *allocator, gsize size, GstAllocationParams *params)
{
  (void) params;
  gsize page = sysconf (_SC_PAGESIZE);
  gsize whole_pages = (size + page - 1) / page * page;
  GstMemory *memory = gst_dmabuf_allocator_alloc (allocator, new_dmabuf (whole_pages), whole_pages);
  gst_memory_resize (memory, 0, size);
  return memory;
}

static void
lab_frames_class_init (LabFramesClass *klass)
{
  GST_ALLOCATOR_CLASS (klass)->alloc = lab_frames_alloc;
}

static void
lab_frames_init (LabFrames *frames)
{
  GST_OBJECT_FLAG_UNSET (frames, GST_ALLOCATOR_FLAG_CUSTOM_ALLOC);
}

/* The element */
G_DECLARE_FINAL_TYPE (LabDmabuf, lab_dmabuf, LAB, DMABUF, GstVideoFilter)
struct _LabDmabuf { GstVideoFilter parent; };
G_DEFINE_TYPE (LabDmabuf, lab_dmabuf, GST_TYPE_VIDEO_FILTER)

static gboolean
lab_dmabuf_decide_allocation (GstBaseTransform *element, GstQuery *query)
{
  GstCaps *caps;
  GstVideoInfo info;
  (void) element;
  gst_query_parse_allocation (query, &caps, NULL);
  if (!caps || !gst_video_info_from_caps (&info, caps))
    return FALSE;

  GstBufferPool *pool = gst_video_buffer_pool_new ();
  GstAllocator *frames = gst_object_ref_sink (g_object_new (lab_frames_get_type (), NULL));
  GstStructure *config = gst_buffer_pool_get_config (pool);
  gst_buffer_pool_config_set_params (config, caps, info.size, FRAMES, 0);
  gst_buffer_pool_config_set_allocator (config, frames, NULL);
  gst_buffer_pool_config_add_option (config, GST_BUFFER_POOL_OPTION_VIDEO_META);
  gboolean ready = gst_buffer_pool_set_config (pool, config);

  while (gst_query_get_n_allocation_pools (query) > 0)
    gst_query_remove_nth_allocation_pool (query, 0);
  gst_query_add_allocation_pool (query, pool, info.size, FRAMES, 0);
  gst_object_unref (frames);
  gst_object_unref (pool);
  return ready;
}

static GstFlowReturn
lab_dmabuf_copy (GstVideoFilter *element, GstVideoFrame *from, GstVideoFrame *to)
{
  (void) element;
  return gst_video_frame_copy (to, from) ? GST_FLOW_OK : GST_FLOW_ERROR;
}

static void
lab_dmabuf_class_init (LabDmabufClass *klass)
{
  GstElementClass *element = GST_ELEMENT_CLASS (klass);
  GstCaps *any = gst_caps_new_empty_simple ("video/x-raw");
  gst_element_class_add_pad_template (element,
      gst_pad_template_new ("sink", GST_PAD_SINK, GST_PAD_ALWAYS, any));
  gst_element_class_add_pad_template (element,
      gst_pad_template_new ("src", GST_PAD_SRC, GST_PAD_ALWAYS, any));
  gst_caps_unref (any);
  gst_element_class_set_static_metadata (element, "Lab dma-buf", "Filter/Video",
      "Copies frames into dma-buf memory", "AMS Access");
  GST_BASE_TRANSFORM_CLASS (klass)->decide_allocation = lab_dmabuf_decide_allocation;
  GST_VIDEO_FILTER_CLASS (klass)->transform_frame = lab_dmabuf_copy;
}

static void lab_dmabuf_init (LabDmabuf *element) { (void) element; }
