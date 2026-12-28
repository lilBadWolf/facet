# Facet face firmware for Waveshare's ESP32-S3 AMOLED boards. FACET_BOARD (environment) picks one:
#   square (default)  ESP32-S3-Touch-AMOLED-2.16
#   round             ESP32-S3-Touch-AMOLED-1.75C. Keep its build apart from the square one's:
#                     FACET_BOARD=round idf.py -B build-round -D SDKCONFIG=build-round/sdkconfig build
# Requires ESP-IDF v5.5+ (Waveshare's BSP requires it).
cmake_minimum_required(VERSION 3.16)
if("$ENV{FACET_BOARD}" STREQUAL "round")
    set(FACET_BOARD round)
    if(NOT SDKCONFIG_DEFAULTS)
        set(SDKCONFIG_DEFAULTS "sdkconfig.defaults;boards/round/sdkconfig.defaults")
    endif()
    set(FACET_PROJECT facet-round)   # a board refuses an update built for the other one by this name
else()
    set(FACET_BOARD square)
    set(FACET_PROJECT facet)
endif()
set(EXTRA_COMPONENT_DIRS "${CMAKE_CURRENT_LIST_DIR}/boards/${FACET_BOARD}")
include($ENV{IDF_PATH}/tools/cmake/project.cmake)
project(${FACET_PROJECT})
