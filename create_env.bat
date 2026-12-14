@echo off
title LaserWeb .env file creator
if exist "%~dp0.env" (
    echo Existing .env left unchanged.
    exit /b 0
)
copy /-Y "%~dp0conf.env" "%~dp0.env"
