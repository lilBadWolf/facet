# EyeBot: a camera node for the house. It joins Wi-Fi, announces itself as _facet._tcp kind=camera so
# the tool server's cameras pick it up, and serves a snapshot (/capture), a live MJPEG view (/stream),
# an RTSP stream (rtsp://<it>/) and a dashboard (/). Two boards (main/board.h), told apart by the chip:
#   esp32    ESP32-CAM (AI-Thinker layout: ESP32 + OV3660/OV2640, 4 MB PSRAM, 4 MB flash)
#   esp32s3  Waveshare ESP32-S3-CAM-OVxxxx: also a speaker and microphones
# Build (ESP-IDF 5.5):  idf.py set-target esp32 && idf.py build
#   IDF_TARGET=esp32s3 idf.py -B build-s3 -D SDKCONFIG=build-s3/sdkconfig build
cmake_minimum_required(VERSION 3.16)
set(EYEBOT_PROJECT eyebot)
if("$ENV{IDF_TARGET}" STREQUAL "esp32s3" OR "${IDF_TARGET}" STREQUAL "esp32s3")
    set(EYEBOT_PROJECT eyebot-s3)          # a board refuses an update built for the other one by this name
    if(NOT SDKCONFIG_DEFAULTS)
        set(SDKCONFIG_DEFAULTS "sdkconfig.defaults;boards/s3/sdkconfig.defaults")
    endif()
endif()
include($ENV{IDF_PATH}/tools/cmake/project.cmake)
project(${EYEBOT_PROJECT})
