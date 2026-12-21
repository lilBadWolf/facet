# EyeBot: firmware for the ESP32-CAM camera boards (AI-Thinker layout: ESP32 + OV3660/OV2640,
# 4 MB PSRAM, 4 MB flash). A camera node for the house: it joins Wi-Fi, announces itself as
# _facet._tcp kind=camera so the tool server's cameras pick it up, and serves a snapshot
# (/capture), a live MJPEG view (/stream), an RTSP stream (rtsp://<it>/) and a dashboard (/).
# Build: idf.py set-target esp32 && idf.py build   (ESP-IDF 5.5)
cmake_minimum_required(VERSION 3.16)
set(PROJECT_VER "1")
include($ENV{IDF_PATH}/tools/cmake/project.cmake)
project(eyebot)
