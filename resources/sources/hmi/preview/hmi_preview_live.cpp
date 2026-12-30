/**
 * @file hmi_preview_live.cpp
 * @brief Live elements of the editor's preview (hmi_unit_live_* in hmi_preview.h): elements created from the factory
 *        table and placed in the shown screen exactly where its next build attaches them, so a new element is drawn
 *        before that build ends. Built with the declarations of the widget library that provides the screen base
 *        (hmi_preview_widgets.hpp, written by the build), so it is the same object in every project; product hosts
 *        never link it.
 */
#include "hmi_preview.h"
#include "hmi_preview_factory.h"
#include "hmi_preview_widgets.hpp"

/** The screen built in the instance's slot, or null, and its page (-1: none); generated with the unit. */
hmi::HMISCREEN *hmi_preview_mounted_screen(void *unit);
int hmi_preview_mounted_page(void *unit);

namespace {

/** Elements a screen may have created, taken off or moved before a build replaces them. */
constexpr int kLiveMax = 256;

/** An element the preview created (`type` >= 0) or took off or moved (`type` -1, compiled with the screen). */
struct Live {
    int id;
    int type;
    void *element;
    /** The container's object, as screen code addresses it, and its ::hmi_live_container kind; null while detached. */
    void *parent;
    int parent_kind;
};

Live g_live[kLiveMax];
int g_live_count;
/** The page whose screen the entries belong to. */
int g_live_page = -1;

hmi::HMIELEMENT *as_element(void *element) {
    return static_cast<hmi::HMIELEMENT *>(element);
}

/** The screen's element numbered `id`, or null. */
hmi::HMIELEMENT *item(hmi::HMISCREEN *screen, int id) {
    return as_element(screen->ITEMBYID(id).get_void());
}

int live_index(int id) {
    for (int i = 0; i < g_live_count; i++)
        if (g_live[i].id == id) return i;
    return -1;
}

/** The container object of element `parent` (0: the screen's own stack) for a child of kind `kind`, or null. */
void *container_of(hmi::HMISCREEN *screen, int parent, int kind) {
    if (parent == 0) return kind == HMI_LIVE_STACK ? &screen->ROOT : nullptr;
    return item(screen, parent);
}

/**
 * Puts `element` into `container` before child `before` and into the drawing order before `draw_before` (0: last),
 * followed by the parts it is made of; false when either is not there.
 */
bool place(hmi::HMISCREEN *screen, void *container, void *element, int before, int draw_before) {
    hmi::HMIELEMENT *next_child = before > 0 ? item(screen, before) : nullptr;
    hmi::HMIELEMENT *next_drawn = draw_before > 0 ? item(screen, draw_before) : nullptr;
    if ((before > 0 && !next_child) || (draw_before > 0 && !next_drawn)) return false;
    if (!static_cast<hmi::HMICONTAINER *>(container)->INSERTCHILD(as_element(element), next_child).get()) return false;
    screen->INSERTITEM(as_element(element), next_drawn);
    screen->ADOPT(as_element(element));
    return true;
}

/** Takes `element` and the parts it is made of out of the drawing order, and `element` out of `container`. */
void unplace(hmi::HMISCREEN *screen, void *container, void *element) {
    screen->DISOWN(as_element(element));
    screen->REMOVEITEM(as_element(element));
    static_cast<hmi::HMICONTAINER *>(container)->REMOVECHILD(as_element(element));
}

/** The shown screen, forgetting the entries of a screen that is gone. */
hmi::HMISCREEN *shown(void *unit) {
    hmi_unit_live_sync(unit);
    hmi::HMISCREEN *screen = hmi_preview_mounted_screen(unit);
    if (screen) g_live_page = hmi_preview_mounted_page(unit);
    return screen;
}

}  // namespace

extern "C" {

int hmi_unit_live_add(void *unit, int type, int parent, int parent_kind, int before, int draw_before) {
    hmi::HMISCREEN *screen = shown(unit);
    if (!screen || g_live_count >= kLiveMax) return -1;
    void *container = container_of(screen, parent, parent_kind);
    if (!container) return -1;
    void *element = hmi_factory_create(type);
    if (!element) return -1;
    const int id = screen->NEXTID.get();
    static_cast<hmi::HMIELEMENT *>(element)->SETID(id);
    if (!place(screen, container, element, before, draw_before)) {
        hmi_factory_destroy(type, element);
        return -1;
    }
    screen->NEXTID.set(id + 1);
    g_live[g_live_count++] = Live{id, type, element, container, parent_kind};
    return id;
}

int hmi_unit_live_detach(void *unit, int element, int parent, int parent_kind) {
    hmi::HMISCREEN *screen = shown(unit);
    if (!screen) return -1;
    int i = live_index(element);
    if (i >= 0 && !g_live[i].parent) return -1;
    if (i < 0) {
        void *compiled = item(screen, element);
        void *container = container_of(screen, parent, parent_kind);
        if (!compiled || !container || g_live_count >= kLiveMax) return -1;
        i = g_live_count++;
        g_live[i] = Live{element, -1, compiled, container, parent_kind};
    }
    unplace(screen, g_live[i].parent, g_live[i].element);
    g_live[i].parent = nullptr;
    return 0;
}

int hmi_unit_live_attach(void *unit, int element, int parent, int parent_kind, int before, int draw_before) {
    hmi::HMISCREEN *screen = shown(unit);
    const int i = live_index(element);
    if (!screen || i < 0 || g_live[i].parent) return -1;
    void *container = container_of(screen, parent, parent_kind);
    if (!container || !place(screen, container, g_live[i].element, before, draw_before)) return -1;
    g_live[i].parent = container;
    g_live[i].parent_kind = parent_kind;
    return element;
}

int hmi_unit_live_set_num(void *unit, int element, int setter, double value) {
    const int i = live_index(element);
    if (!shown(unit) || i < 0 || g_live[i].type < 0) return -1;
    return hmi_factory_set_num(g_live[i].type, g_live[i].element, setter, value);
}

int hmi_unit_live_set_str(void *unit, int element, int setter, const char *value) {
    const int i = live_index(element);
    if (!shown(unit) || i < 0 || g_live[i].type < 0 || !value) return -1;
    return hmi_factory_set_str(g_live[i].type, g_live[i].element, setter, value);
}

int hmi_unit_live_remove(void *unit, int element) {
    hmi::HMISCREEN *screen = shown(unit);
    const int i = live_index(element);
    if (!screen || i < 0 || g_live[i].type < 0) return -1;
    for (int k = 0; k < g_live_count; k++)
        if (g_live[k].parent == g_live[i].element) return -1;
    if (g_live[i].parent) unplace(screen, g_live[i].parent, g_live[i].element);
    hmi_factory_destroy(g_live[i].type, g_live[i].element);
    g_live[i] = g_live[--g_live_count];
    return 0;
}

void hmi_unit_live_sync(void *unit) {
    if (g_live_count == 0 || (hmi_preview_mounted_screen(unit) && hmi_preview_mounted_page(unit) == g_live_page)) return;
    for (int i = 0; i < g_live_count; i++)
        if (g_live[i].type >= 0) hmi_factory_destroy(g_live[i].type, g_live[i].element);
    g_live_count = 0;
}

}  // extern "C"
