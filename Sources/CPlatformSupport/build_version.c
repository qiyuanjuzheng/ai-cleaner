#include "CPlatformSupport.h"

#ifndef AI_CLEANER_CORE_VERSION
#define AI_CLEANER_CORE_VERSION dev
#endif

#define AICL_STRINGIFY_TOKEN(value) #value
#define AICL_STRINGIFY(value) AICL_STRINGIFY_TOKEN(value)

const char *aicl_core_build_version(void) {
    return AICL_STRINGIFY(AI_CLEANER_CORE_VERSION);
}
