set(srcs "main.c" "net.c" "improv.c" "cam.c" "server.c" "rtsp.c")
if(IDF_TARGET STREQUAL "esp32s3")          # the board with sound (board.h)
    list(APPEND srcs "board_s3.c" "sound.c" "talk.c" "play.c" "../../firmware/common/vad.c")
else()
    list(APPEND srcs "board_cam.c")
endif()
idf_component_register(
    SRCS ${srcs}
    INCLUDE_DIRS "." "../../firmware/common"
    REQUIRES bt json esp_http_client esp_http_server esp_wifi esp_timer nvs_flash esp_driver_gpio esp_driver_i2c esp_driver_i2s esp_driver_ledc esp_driver_uart esp_driver_usb_serial_jtag esp_app_format app_update mbedtls vfs
    EMBED_TXTFILES "dashboard.html"
)
# The camera driver's writes to the sensor go through cam.c, which repeats one that got lost.
target_link_options(${COMPONENT_LIB} INTERFACE "-Wl,--wrap=SCCB_Write16" "-Wl,--wrap=SCCB_Write")
